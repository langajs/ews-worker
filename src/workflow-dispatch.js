function rejected(message) {
  return Object.assign(new Error(message), { retryable: false });
}

function accepted(planId, instanceId) {
  return Response.json({
    success: true, status: 'accepted', plan_id: planId, workflow_instance_id: instanceId,
  }, { status: 202 });
}

export async function createImageWorkflow(env, platform, plan, secret, replay) {
  let body;
  try { body = JSON.parse(plan.payload); }
  catch { throw rejected('工作流参数无效'); }
  if (!body || body.plan_id !== plan.id || body.task_id !== plan.task_id ||
      body.workflow_type !== plan.webhook_type || (secret && body.callback_secret !== secret)) {
    throw rejected('推送计划或回调密钥无效');
  }
  const attempt = Number(plan.retry_count);
  const id = `${plan.id}-${attempt}`;
  const params = {
    ...body, platform, attempt, callback_secret: secret,
    callback_url: new URL('/api/callback', env.CALLBACK_ORIGIN).href,
  };
  // 先查持久化结果。20 分钟兜底或 sidecar 重试只重放回调，不再付费出图。
  const previous = await env.DB.prepare(`SELECT attempt,provider,status,result_json FROM image_jobs
    WHERE plan_id=? ORDER BY attempt DESC,
      CASE status WHEN 'succeeded' THEN 0 WHEN 'pending' THEN 1
        WHEN 'unknown' THEN 2 WHEN 'submitting' THEN 3 ELSE 4 END,
      updated_at DESC, started_at DESC LIMIT 1`).bind(plan.id).first();
  if (previous?.attempt === attempt) {
    if (previous.status !== 'pending') return accepted(plan.id, id);
    // 兜底续查可能在复制任务 ID 后、实例创建前中断。
    const state = await env.IMAGE_WORKFLOW.get(id).then(instance => instance.status()).catch(() => null);
    if (state && state.status !== 'unknown') return accepted(plan.id, id);
  }
  const saved = previous?.result_json && JSON.parse(previous.result_json);
  if (previous?.status === 'succeeded' || (previous?.status === 'failed' && saved?.retryable === false)) {
    await replay({ ...saved, workflow_attempt: attempt, callback_secret: secret });
    return accepted(plan.id, `${plan.id}-${previous.attempt}`);
  }
  if (['unknown','submitting'].includes(previous?.status)) {
    throw rejected('模型受理状态不明，请先核对供应商记录');
  }
  if (previous?.status === 'pending' && previous.attempt !== attempt) {
    // 上一轮查询中断。复用供应商 ID，若已切备用还要带上主模型失败记录。
    await env.DB.prepare(`INSERT OR IGNORE INTO image_jobs
      (plan_id,attempt,provider,grsai_task_id,status,result_json,started_at,updated_at)
      SELECT plan_id,?,provider,grsai_task_id,status,result_json,started_at,updated_at
      FROM image_jobs WHERE plan_id=? AND attempt=?`).bind(attempt, plan.id, previous.attempt).run();
  }
  // 同一计划的同一轮只有一个实例，覆盖 D1 首次写入之前的并发创建和 ACK 丢失。
  try {
    const instance = await env.IMAGE_WORKFLOW.create({ id, params });
    return accepted(plan.id, instance.id);
  } catch (err) {
    const existing = await env.IMAGE_WORKFLOW.get(id).then(instance => instance.status()).catch(() => null);
    if (existing && !['unknown','errored','terminated'].includes(existing.status)) return accepted(plan.id, id);
    throw err;
  }
}

// 这里的成功仅表示 BullMQ 已持久化任务。须等到 sidecar 直传 R2 并再次回调才能完成计划。
export async function enqueueSidecar(env, body, secret) {
  const { task_id, plan_id, sub_task_id, set_index, image_type, image_position, workflow_attempt } = body;
  const response = await env.IMAGE_SIDECAR.fetch('http://ews-image-sidecar:3000/v1/image-jobs', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(12000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.WORKFLOW_SERVICE_TOKEN}` },
    body: JSON.stringify({
      task_id, plan_id, sub_task_id, set_index, image_type, image_position, workflow_attempt,
      callback_secret: secret, source_url: body.image_url,
      ticket_url: new URL('/api/internal/r2-upload-ticket', env.CALLBACK_ORIGIN).href,
    }),
  });
  const ack = await response.json().catch(() => null);
  if (response.status !== 202 || ack?.success !== true || !ack.job_id) {
    const permanent = response.status >= 400 && response.status < 500 && ![408,425,429].includes(response.status);
    throw Object.assign(new Error(`图片队列未接受任务 (HTTP ${response.status})`), { permanent });
  }
  return ack;
}
