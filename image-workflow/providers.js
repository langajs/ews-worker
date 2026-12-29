import { DEFAULT_PROMPTS, DEFAULT_SUB_PROMPTS } from './defaults.js';
import { parseMetadata, prepareMetadata } from './metadata.js';

const clean = value => String(value ?? '').trim();
const isMetadata = payload => ['title', 'metadata'].includes(payload.workflow_type);
const isJst = payload => payload.platform === 'jst' || payload.workflow_type === 'metadata';

export function promptKeys(payload) {
  if (isMetadata(payload)) return [isJst(payload) ? 'jst_metadata' : 'metadata'];
  const type = payload.image_type;
  if (type === 'sub' && !isJst(payload)) {
    const pos = Number(payload.image_position);
    return ['system', `sub_${DEFAULT_SUB_PROMPTS[pos] ? pos : 2}`];
  }
  const key = isJst(payload) ? `jst_${type}` : type;
  if (!['main', 'sku', 'jst_main', 'jst_sub', 'jst_detail', 'jst_sku'].includes(key)) {
    throw new Error('无效的图片类型');
  }
  return [key];
}

function auxiliaryImages(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return []; }
  }
  return Array.isArray(value) ? value.map(clean).filter(Boolean) : [];
}

export function prepareGeneration(payload, rows = {}) {
  const [key, positionKey] = promptKeys(payload);
  const selected = key => clean(rows[key]?.content) ? rows[key] : { content: DEFAULT_PROMPTS[key], version: 0 };
  const system = selected(key);
  const position = positionKey ? selected(positionKey) : null;
  const promptVersion = { system: Number(system.version) || 0, position: Number(position?.version) || 0 };
  if (isMetadata(payload)) return { ...prepareMetadata(payload, system.content), promptVersion };

  let finalPrompt = system.content;
  let imagesArray = [clean(payload.reference_image), ...auxiliaryImages(payload.auxiliary_images)].filter(Boolean);
  const detail = payload.image_type === 'detail';
  if (payload.image_type === 'sku') {
    const description = clean(payload.sku_description);
    if (description) {
      finalPrompt = description;
      promptVersion.system = 0;
    }
    imagesArray = [clean(payload.sku_image)].filter(Boolean);
  } else if (position) {
    const separator = finalPrompt.endsWith('\n') || position.content.startsWith('\n') ? '' : '\n';
    finalPrompt += separator + position.content + '\n';
  } else if (isJst(payload)) {
    const description = clean(detail ? payload.detail_description : payload.main_description);
    finalPrompt += `\n图片位置：${Number(payload.image_position) || 1}。`;
    if (description) finalPrompt += `\n用户要求：${description}`;
  }
  return { finalPrompt, imagesArray, promptVersion, size: detail ? '864x1152' : '1024x1024' };
}

const providers = {
  grsai: { submit: 'https://grsai.dakka.com.cn/v1/api/generate', poll: 'https://grsai.dakka.com.cn/v1/api/result?id=' },
  lk888: { submit: 'https://api.lk888.ai/v1/media/generate', poll: 'https://api.lk888.ai/v1/media/status?task_id=' },
  metadata: { submit: 'https://api.deepseek.com/chat/completions' },
};

function headers(provider, apiKey) {
  if (!providers[provider]?.submit) throw new Error('无效的模型服务');
  const token = typeof apiKey === 'string' ? apiKey.trim().replace(/^Bearer\s+/i, '') : '';
  if (!token || !/^[\x21-\x7e]+$/.test(token)) throw new Error('分组模型密钥缺失或格式无效');
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
}

// 仅在实际请求所在的 step 内构建，禁止将含凭证的 init 写入检查点。
export function buildSubmitRequest(provider, prepared, apiKey, modelName) {
  const { finalPrompt: prompt, imagesArray: images, size } = prepared;
  const init = { method: 'POST', headers: headers(provider, apiKey), redirect: 'manual' };
  if (provider === 'metadata') {
    const content = images.length ? [
      { type: 'text', text: prompt }, ...images.map(url => ({ type: 'image_url', image_url: { url } })),
    ] : prompt;
    init.body = JSON.stringify({
      model: 'deepseek-v4-flash',
      messages: [
        { role: 'system', content: prepared.jst ? '你只输出符合要求的严格JSON，不输出Markdown或解释。' : '你只输出符合要求的严格 JSON，不输出 Markdown 或解释。' },
        { role: 'user', content },
      ],
      stream: false,
    });
  } else if (provider === 'lk888') {
    const model = modelName || 'tt-image-2';
    init.body = JSON.stringify({
      model, prompt,
      params: model === 'gpt-image-2' ? {
        aspect_ratio: '1:1', images, n: 1, quality: 'auto', resolution: '1K', response_format: 'url', size,
      } : {
        background: 'auto', complexity: 'medium', output_format: 'png',
        quality: 'auto', size: '1024x1024', version: 'flare', images,
      },
    });
  } else {
    init.body = JSON.stringify({ model: modelName || 'gpt-image-2', prompt, images, aspectRatio: size, replyType: 'async' });
  }
  return { url: providers[provider].submit, init };
}

export function buildPollRequest(provider, taskId, apiKey) {
  if (!providers[provider]?.poll || !clean(taskId)) throw new Error('无效的模型查询任务');
  return {
    url: providers[provider].poll + encodeURIComponent(taskId),
    init: { method: 'GET', headers: headers(provider, apiKey), redirect: 'manual' },
  };
}

function firstUrl(value, depth = 0) {
  if (!value || depth > 4) return '';
  if (typeof value === 'string') {
    const url = value.trim();
    return /^https?:\/\/\S+$/i.test(url) ? url : '';
  }
  if (typeof value !== 'object') return '';
  const values = Array.isArray(value) ? value : [
    value.result_url, value.url, value.image_url, value.output_url,
    value.data, value.results, value.images, value.output, value.result, value.payload,
  ];
  for (const item of values) {
    const url = firstUrl(item, depth + 1);
    if (url) return url;
  }
  return '';
}

function responsePayload(body) {
  return [body.data, body.result, body.payload].find(v => v && typeof v === 'object' && !Array.isArray(v)) || body;
}

function failure(error, retryable = true) {
  return { status: 'failed', error, retryable };
}

// 错误消息可能带凭证，只用于匹配明确的拒绝，不写进步骤返回值或回调。
function creationRejected(body, data) {
  const errors = [body, data].flatMap(obj => [obj.msg, obj.message, obj.error, obj.description]);
  return errors.some(err => /任务创建失败|创建任务失败|余额不足|insufficient (?:balance|credits)|task creation failed/i
    .test(typeof err === 'string' ? err : err?.message || ''));
}

function imageResponse(provider, envelope, submission, httpStatus) {
  const body = envelope?.body && typeof envelope.body === 'object' ? envelope.body : envelope || {};
  const data = responsePayload(body);
  const lk888 = provider === 'lk888';
  const ids = data.task_ids || body.task_ids || data['任务ids'] || body['任务ids'];
  const id = lk888
    ? data.task_id || body.task_id || (Array.isArray(ids) && ids[0]) || data.id || body.id
    : body.id || body.task_id || data.id || data.task_id;
  const taskId = typeof id === 'string' || typeof id === 'number' ? clean(id) : '';
  const http = Number(httpStatus ?? envelope?.statusCode ?? body.statusCode);
  const code = Number(body.code ?? data.code);
  const ambiguous = () => ({ ...failure('无法确认图片任务是否受理', false), unknown: true });
  if ([401, 403].includes(http) || [401, 403].includes(code)) return failure('图片服务鉴权失败', false);
  if (submission && lk888 && !taskId && creationRejected(body, data)) return failure('LK888 拒绝创建任务或余额不足');
  if (submission && (http >= 500 || code >= 500)) return ambiguous();
  if (http >= 400 || (lk888 && Number.isFinite(code) && ![0, 200].includes(code)) ||
      data.success === false || body.success === false) return failure('图片服务拒绝请求');
  if (lk888) {
    if (submission) {
      if (taskId) return { status: 'pending', taskId };
      const imageUrl = firstUrl(body);
      return imageUrl ? { status: 'succeeded', imageUrl } : ambiguous();
    }
    // status 是界面文案。任务未终结时，即使有临时链接也不能提前回调。
    if ((data.is_final ?? body.is_final) !== true) return { status: 'pending' };
    const state = clean(data.state || body.state).toLowerCase();
    if (state === 'failed') return failure('LK888 图片生成失败');
    if (state !== 'success') return { status: 'pending' };
    const imageUrl = firstUrl(data.result_url || body.result_url);
    return imageUrl ? { status: 'succeeded', imageUrl } : failure('LK888 未返回结果地址');
  }
  const status = clean(body.status || data.status).toLowerCase();
  if (['failed', 'violation', 'error', 'cancelled', 'canceled'].includes(status)) return failure('GRSAI 图片生成失败');
  if (status === 'succeeded' || status === 'success') {
    const imageUrl = firstUrl(body.results?.[0]?.url || data.results?.[0]?.url);
    return imageUrl ? { status: 'succeeded', imageUrl } : failure('GRSAI 未返回结果地址');
  }
  if (submission && !taskId) return ambiguous();
  return { status: 'pending', ...(taskId && { taskId }) };
}

export function parseSubmission(provider, body, prepared, httpStatus) {
  if (provider !== 'metadata') return imageResponse(provider, body, true, httpStatus);
  try { return { status: 'succeeded', ...parseMetadata(body, prepared) }; }
  catch { return failure('模型返回的商品元数据格式无效'); }
}

export function parsePoll(provider, body) {
  return imageResponse(provider, body, false);
}

export function buildCallback(payload, prepared, result) {
  const { task_id, plan_id, callback_secret, sub_task_id, set_index, image_type, image_position } = payload;
  const title = isMetadata(payload);
  const base = {
    callback_secret, task_id, plan_id,
    ...(title ? { workflow_type: isJst(payload) ? 'metadata' : 'title' } : { sub_task_id, set_index, image_type, image_position }),
  };
  if (result.status !== 'succeeded') {
    return { ...base, error: result.error || '生成失败', retryable: result.retryable !== false };
  }
  if (title) {
    return { ...base, products: result.products, ...(result.variation_labels && { variation_labels: result.variation_labels }) };
  }
  if (result.archive) {
    return {
      ...base,
      r2_key: result.archive.r2_key,
      sha256: result.archive.sha256,
      size_bytes: result.archive.size_bytes,
      content_type: result.archive.content_type,
      prompt_version: prepared.promptVersion,
    };
  }
  return { ...base, image_url: result.imageUrl, prompt_version: prepared.promptVersion };
}
