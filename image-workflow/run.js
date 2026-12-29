import {
  promptKeys, prepareGeneration, buildSubmitRequest, buildPollRequest,
  parseSubmission, parsePoll, buildCallback,
} from './providers.js';
import { getGroupModels, readGroupCiphertext, readGroupKey } from '../src/group-models.js';
import { archiveOriginalImage } from '../src/image-archive.js';

const MAX_POLLS = 90;
const SUBMIT_PRIMARY = {
  retries: { limit: 3, delay: '5 seconds', backoff: 'exponential' }, timeout: '30 seconds',
};
const SUBMIT_BACKUP = {
  retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' }, timeout: '120 seconds',
};
const POLL = {
  retries: { limit: 2, delay: '3 seconds', backoff: 'constant' }, timeout: '30 seconds',
};
const CALLBACK = {
  retries: { limit: 5, delay: '5 seconds', backoff: 'constant' }, timeout: '15 seconds',
};
const ARCHIVE = {
  retries: { limit: 5, delay: '10 seconds', backoff: 'exponential' }, timeout: '120 seconds',
};

function failed(error, retryable = false) {
  return { status: 'failed', error, retryable };
}

function uncertain(provider) {
  return { ...failed(`${provider} 提交结果不明，已停止自动重提，请核对供应商记录`), unknown: true };
}

function permanentHttp(status) {
  return status >= 400 && status < 500 && ![408, 425, 429].includes(status);
}

// Workflows 跨 RPC 返回的异常有时是普通 Error，仅 message 保留原类型前缀。
function isPermanent(err, NonRetryableError) {
  return err instanceof NonRetryableError || err.name === 'NonRetryableError' ||
    /^NonRetryableError:/.test(err.message);
}

// 保留旧账本的主键，仅在选择接口和分组凭据时将历史别名映射为真实渠道。
function channel(id) {
  return id === 'backup' ? 'lk888' : id === 'title' ? 'metadata' : id;
}

async function loadPlan({ env, payload, step }) {
  return step.do('resolve shopee group', async () => {
    const { task_id, plan_id, attempt = 0, workflow_type } = payload;
    const [tasks, jobs] = await env.DB.batch([
      env.DB.prepare(`SELECT t.group_id FROM ews_tasks t JOIN ews_shopee_push_plans p ON t.id=p.task_id
        WHERE t.id=? AND t.platform='shopee' AND p.id=? AND p.retry_count=? AND p.status='processing'
          AND p.webhook_type=?`).bind(task_id, plan_id, attempt, workflow_type),
      env.DB.prepare(`SELECT provider,status FROM image_jobs WHERE plan_id=? AND attempt=?
        ORDER BY status='succeeded' DESC, status='pending' DESC, status='failed' ASC, started_at DESC`)
        .bind(plan_id, attempt),
    ]);
    const groupId = tasks.results[0]?.group_id;
    if (!groupId) return null;
    const { primary, configured, models } = await getGroupModels(env, groupId);
    const order = workflow_type === 'title' ? ['metadata']
      : primary === 'grsai' ? ['grsai', 'lk888'] : ['lk888', 'grsai'];
    const providers = order.filter(id => configured[id] && !jobs.results.some(job => channel(job.provider) === id));
    // 从上一轮恢复时先续查已提交的任务，即使管理员已调换顺序也不能重投。
    const previous = jobs.results[0]?.provider;
    if (previous) {
      if (!order.includes(channel(previous))) return null;
      providers.unshift(previous);
    }
    return { groupId, providers, models };
  });
}

async function fetchPrompts({ env, step, payload, groupId, NonRetryableError }) {
  function prepare(rows) {
    try {
      return prepareGeneration(payload, rows);
    } catch (err) {
      throw new NonRetryableError(err.message);
    }
  }
  try {
    return await step.do('fetch prompts', async () => {
      let keys;
      try { keys = promptKeys(payload); }
      catch (err) { throw new NonRetryableError(err.message); }
      const rows = await env.DB.batch(keys.map(key => env.DB.prepare(`
        SELECT content, version FROM (
          SELECT content,version,1 AS priority FROM ews_group_prompts
            WHERE group_id=? AND prompt_key=? AND is_active=1
          UNION ALL
          SELECT content,version,0 AS priority FROM prompts WHERE prompt_key=? AND is_active=1
        ) ORDER BY priority DESC, version DESC LIMIT 1`).bind(groupId, key, key)));
      return prepare(Object.fromEntries(keys.map((key, i) => [key, rows[i].results?.[0]])));
    });
  } catch (err) {
    if (isPermanent(err, NonRetryableError)) throw err;
    // D1 配置暂时不可读时也将本次使用的默认提示词持久化。
    return step.do('default prompts', async () => prepare({}));
  }
}

// 在同一条 SQL 中校验计划轮次和抢占提交权，防止 ACK 丢失后旧实例再次扣费。
async function reserveSubmission({ env: { DB: db }, payload, groupId }, key, stepAttempt) {
  const now = Date.now();
  const active = `p.id=? AND p.task_id=? AND p.retry_count=? AND p.status='processing'
    AND EXISTS (SELECT 1 FROM ews_tasks WHERE id=p.task_id AND group_id=? AND platform='shopee')`;
  const plan = [key[0], payload.task_id, key[1], groupId];
  const [claim, current] = await db.batch([
    db.prepare(`INSERT INTO image_jobs (plan_id,attempt,provider,status,started_at,updated_at)
      SELECT p.id,p.retry_count,?,'submitting',?,? FROM ews_shopee_push_plans p WHERE ${active}
        AND NOT EXISTS (SELECT 1 FROM image_jobs WHERE plan_id=p.id AND attempt=p.retry_count
          AND provider<>? AND status<>'failed')
      ON CONFLICT(plan_id,attempt,provider) DO UPDATE SET status='submitting',updated_at=excluded.updated_at
      WHERE image_jobs.status='rejected'`).bind(key[2], now, now, ...plan, key[2]),
    db.prepare(`SELECT j.status,j.grsai_task_id,j.result_json FROM image_jobs j
      JOIN ews_shopee_push_plans p ON j.plan_id=p.id AND j.attempt=p.retry_count
      WHERE ${active} AND j.provider=?`).bind(...plan, key[2]),
  ]);
  if (claim.meta.changes === 1) return null;
  const row = current.results[0];
  if (!row) return { status: 'stale' };
  if (row.status === 'pending' && row.grsai_task_id) {
    const pending = JSON.parse(row.result_json || '{}');
    return { status: 'pending', taskId: row.grsai_task_id,
      fingerprint: pending.fingerprint, promptVersion: pending.promptVersion };
  }
  if (row.result_json) {
    const callback = JSON.parse(row.result_json);
    if (row.status === 'unknown') return uncertain(channel(key[2]));
    if (row.status !== 'succeeded') return failed('已有模型任务失败', callback.retryable === true);
    return { status: 'succeeded', callback };
  }
  // 另一个实例仍在提交时不干扰其回调。当前步骤超时重试则按受理状态不明处理。
  return stepAttempt > 1 ? uncertain(key[2]) : { status: 'busy' };
}

async function credentials(ctx, provider, snapshot) {
  try {
    const key = await readGroupKey(ctx.env, ctx.groupId, provider, snapshot);
    if (key) return key;
  } catch { /* 只将固定的错误信息带出步骤 */ }
  throw new ctx.NonRetryableError('当前分组的模型密钥不可用');
}

function safeResult(result, token, provider) {
  // 即使上游将请求头拼到任务 ID 或输出 URL，也不能写入检查点。
  if (JSON.stringify(result).includes(token.replace(/^Bearer\s+/i, ''))) return uncertain(provider);
  return result;
}

async function submit(ctx, key, prepared, stepAttempt, snapshot) {
  const { env, fetch, NonRetryableError } = ctx;
  const provider = channel(key[2]);
  const prior = await reserveSubmission(ctx, key, stepAttempt);
  if (prior) return prior;
  const token = await credentials(ctx, provider, snapshot);
  let request;
  try {
    request = buildSubmitRequest(provider, prepared, token, ctx.models?.[provider]);
  } catch {
    throw new NonRetryableError('分组模型请求配置无效');
  }
  const headers = new Headers(request.init.headers);
  headers.set('Idempotency-Key', key.join('-'));
  const res = await fetch(request.url, {
    ...request.init, headers, redirect: 'manual',
    signal: AbortSignal.timeout(provider === 'grsai' ? 25000 : 110000),
  }).catch(() => null);
  if (!res) return uncertain(provider);
  if (res.status === 429 || res.status === 425) {
    await env.DB.prepare(`UPDATE image_jobs SET status='rejected',updated_at=?
      WHERE plan_id=? AND attempt=? AND provider=? AND status='submitting'`).bind(Date.now(), ...key).run();
    throw new Error(`${provider} HTTP ${res.status}`);
  }
  if (permanentHttp(res.status)) throw new NonRetryableError(`${provider} HTTP ${res.status}`);
  if (!res.ok && !(provider === 'lk888' && res.status === 500)) return uncertain(provider);
  const body = await res.json().catch(() => null);
  if (!body) return uncertain(provider);
  const result = parseSubmission(provider, body, prepared, res.status);
  return result.unknown ? uncertain(provider) : safeResult(result, token, provider);
}

async function poll(ctx, name, provider, taskId, snapshot) {
  const { step, fetch, NonRetryableError } = ctx;
  for (let i = 0; i < MAX_POLLS; i++) {
    await step.sleep(`poll-wait-${name}-${i}`, '10 seconds');
    const result = await step.do(`poll-${name}-${i}`, POLL, async () => {
      const token = await credentials(ctx, provider, snapshot);
      const { url, init } = buildPollRequest(provider, taskId, token);
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(25000) }).catch(() => null);
      if (!res) throw new Error('模型查询连接失败');
      if (permanentHttp(res.status)) throw new NonRetryableError(`${provider} HTTP ${res.status}`);
      if (!res.ok) throw new Error(`${provider} HTTP ${res.status}`);
      const body = await res.json().catch(() => null);
      if (!body) throw new Error('模型查询响应无效');
      return safeResult(parsePoll(provider, body), token, provider);
    });
    if (result.status !== 'pending') return result;
  }
  return failed(`${name} timed out after 900s`, true);
}

async function archiveModelImage(ctx, name, outcome, promptVersion) {
  try {
    const archive = await ctx.step.do(`archive ${name} original`, ARCHIVE, () =>
      archiveOriginalImage(ctx.env, outcome.imageUrl, ctx.payload, ctx.fetch));
    return { status: 'succeeded', archive, ...(promptVersion && { promptVersion }) };
  } catch (err) {
    return failed(`模型原始图片保存失败: ${err.message}`);
  }
}

async function generate(ctx, name, key, prepared) {
  const { step, env, NonRetryableError } = ctx;
  const provider = channel(key[2]);
  const config = name === 'backup' ? SUBMIT_BACKUP :
    provider === 'grsai' ? SUBMIT_PRIMARY : { ...SUBMIT_PRIMARY, timeout: '120 seconds' };
  // 单独固定密文。D1 读取重试在抢占前完成，轮询期间修改分组配置不切换密钥。
  const { snapshot, fingerprint } = await step.do(`lock ${name} credential`, async () => {
    const snapshot = await readGroupCiphertext(env, ctx.groupId, provider);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(snapshot));
    return { snapshot, fingerprint: btoa(String.fromCharCode(...new Uint8Array(digest))) };
  });
  let result;
  try {
    result = await step.do(`submit ${name}`, config, async ({ attempt = 1 } = {}) =>
      submit(ctx, key, prepared, attempt, snapshot));
  } catch (err) {
    if (isPermanent(err, NonRetryableError)) return failed(err.message.replace(/^NonRetryableError:\s*/, ''));
    if (/HTTP (429|425)$/.test(err.message)) return failed(`${provider} 请求限流`, true);
    return uncertain(provider);
  }
  if (result.status !== 'pending') {
    return result.status === 'succeeded' && result.imageUrl
      ? archiveModelImage(ctx, name, result, prepared.promptVersion) : result;
  }
  if (result.fingerprint && result.fingerprint !== fingerprint) {
    return { ...failed('提交后分组密钥已变更，请核对原任务'), unknown: true };
  }
  // D1 写入故障只能重试写入，不能被视为主模型失败后再次扣费。
  const promptVersion = result.promptVersion || prepared.promptVersion;
  await step.do(`save ${name} task`, async () => {
    await env.DB.prepare(`UPDATE image_jobs SET status='pending',grsai_task_id=?,result_json=?,updated_at=?
      WHERE plan_id=? AND attempt=? AND provider=? AND status='submitting'`)
      .bind(result.taskId, JSON.stringify({ fingerprint, promptVersion }), Date.now(), ...key).run();
  });
  try {
    const outcome = await poll(ctx, name, provider, result.taskId, snapshot);
    if (outcome.status === 'succeeded' && outcome.imageUrl) {
      return archiveModelImage(ctx, name, outcome, promptVersion);
    }
    return { ...outcome, promptVersion };
  } catch (err) {
    if (isPermanent(err, NonRetryableError)) return failed(`${provider} 任务查询被拒绝`);
    return { ...failed(`${provider} 无法确认原任务结果，请核对供应商记录`), unknown: true };
  }
}

async function saveResult(ctx, name, key, prepared, result) {
  const { payload, env, step } = ctx;
  return step.do(`save ${name} result`, async () => {
    const callback = result.callback ? { ...result.callback } : buildCallback(payload, prepared, result);
    if (result.promptVersion && callback.image_url) callback.prompt_version = result.promptVersion;
    delete callback.secret;
    delete callback.callback_secret;
    delete callback.callback_url;
    callback.workflow_attempt = key[1];
    const status = result.unknown ? 'unknown' : result.status;
    const statements = [env.DB.prepare(`UPDATE image_jobs SET status=?,result_json=?,updated_at=?
      WHERE plan_id=? AND attempt=? AND provider=? AND status IN ('submitting','rejected','pending')`)
      .bind(status, JSON.stringify(callback), Date.now(), ...key)];
    if (name === 'primary' && ctx.providers.length > 1 && result.status === 'failed' && result.retryable) {
      // 备用模型有自己的 900 秒额度，避免 20 分钟兜底与活跃的备用任务并发。
      statements.push(env.DB.prepare(`UPDATE ews_shopee_push_plans SET processing_at=datetime('now'),updated_at=datetime('now')
        WHERE id=? AND task_id=? AND retry_count=? AND status='processing'`)
        .bind(payload.plan_id, payload.task_id, key[1]));
    }
    const [, refreshed] = await env.DB.batch(statements);
    return { callback, stale: refreshed?.meta.changes === 0 };
  });
}

async function sendCallback(ctx, succeeded, callback) {
  const { payload, step, fetch, NonRetryableError } = ctx;
  await step.do(succeeded ? 'callback worker' : 'callback failure', CALLBACK, async () => {
    const res = await fetch(payload.callback_url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...callback, workflow_attempt: payload.attempt ?? 0, callback_secret: payload.callback_secret }),
      redirect: 'manual', signal: AbortSignal.timeout(12000),
    });
    if (permanentHttp(res.status)) throw new NonRetryableError(`callback HTTP ${res.status}`);
    if (!res.ok || (await res.json().catch(() => null))?.success === false) {
      throw new Error(`callback failed: HTTP ${res.status}`);
    }
  });
}

export async function runImageWorkflow(payload, step, env, runtime) {
  if (payload.platform !== 'shopee' || payload.workflow_type === 'metadata') {
    return { status: 'stale', plan_id: payload.plan_id };
  }
  const ctx = { payload, step, env, ...runtime };
  const plan = await loadPlan(ctx);
  if (!plan) return { status: 'stale', plan_id: payload.plan_id };
  ctx.groupId = plan.groupId;
  ctx.providers = plan.providers;
  ctx.models = plan.models;
  let prepared;
  try {
    if (!ctx.providers.length) throw new Error('当前分组未配置对应的模型密钥');
    prepared = await fetchPrompts(ctx);
  } catch (err) {
    const failure = failed(err.message);
    await sendCallback(ctx, false, buildCallback(payload, { promptVersion: { system: 0, position: 0 } }, failure));
    return { status: 'failed', plan_id: payload.plan_id };
  }
  for (const [index, provider] of ctx.providers.entries()) {
    const name = payload.workflow_type === 'title' ? 'title' : index === 0 ? 'primary' : 'backup';
    const key = [payload.plan_id, payload.attempt ?? 0, provider];
    const result = await generate(ctx, name, key, prepared);
    if (result.status === 'busy' || result.status === 'stale') return { status: result.status, plan_id: payload.plan_id };
    const { callback, stale } = await saveResult(ctx, name, key, prepared, result);
    if (stale) return { status: 'stale', plan_id: payload.plan_id };
    if (index + 1 < ctx.providers.length && result.status === 'failed' && result.retryable) continue;
    await sendCallback(ctx, result.status === 'succeeded', callback);
    return { status: result.status, plan_id: payload.plan_id, provider: channel(provider) };
  }
}
