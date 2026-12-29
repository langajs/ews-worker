import { isGroupAdmin, isSystemAdmin } from './admin-access.js';

const defaults = { lk888: 'tt-image-2', grsai: 'gpt-image-2' };
const providers = [...Object.keys(defaults), 'metadata'];
const encoder = new TextEncoder();
const validObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// 身份由入口 requireAuth 注入，不从业务请求体读取。组管理员的配置权限独立于个人平台权限。
export async function resolveGroupScope(request, env, error) {
  const auth = request.auth;
  const admin = isSystemAdmin(auth);
  if (!admin && !isGroupAdmin(auth)) return { response: error('无权访问', 403) };
  const ids = new URL(request.url).searchParams.getAll('group_id');
  if (ids.length > 1) return { response: error('分组参数重复') };
  const groupId = ids[0]?.trim() || auth.group_id || 'default';
  if (!admin && groupId !== auth.group_id) return { response: error('无权访问该分组', 403) };
  const group = await env.DB.prepare('SELECT id FROM ews_groups WHERE id = ?').bind(groupId).first();
  if (!group) return { response: error('分组不存在', 404) };
  return { groupId };
}

const decode64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

async function masterKey(base64) {
  try {
    const bytes = decode64(base64);
    if (bytes.length === 32) return await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  } catch { /* 不将解码异常或输入值传给调用方 */ }
  throw new Error('分组模型主密钥未配置或格式无效');
}

function algorithm(groupId, provider, iv) {
  if (!groupId || !providers.includes(provider)) throw new Error('分组或模型渠道无效');
  const additionalData = encoder.encode(JSON.stringify(['ews_group_models:v1', groupId, provider]));
  return { name: 'AES-GCM', iv, additionalData };
}

// 独立 IV + 带认证标签的密文。分组和渠道作为 AAD，密文跨组或跨渠道复制将无法解密。
export async function encryptGroupKey(masterKeyBase64, groupId, provider, secret) {
  const key = await masterKey(masterKeyBase64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt(algorithm(groupId, provider, iv), key, encoder.encode(secret));
  return 'v1.' + btoa(String.fromCharCode(...iv, ...new Uint8Array(encrypted)));
}

export async function readGroupCiphertext(env, groupId, provider) {
  if (!providers.includes(provider)) throw new Error('模型渠道无效');
  const row = await env.DB.prepare(`SELECT ${provider}_ciphertext AS ciphertext FROM ews_group_models WHERE group_id = ?`)
    .bind(groupId).first();
  return row?.ciphertext || '';
}

// 工作流可固定提交时的密文快照，在每次请求所在的 step 内解密，不将明文写入检查点。
export async function readGroupKey(env, groupId, provider, snapshot) {
  const ciphertext = snapshot ?? await readGroupCiphertext(env, groupId, provider);
  if (!ciphertext) return '';
  const key = await masterKey(env.GROUP_MODEL_MASTER_KEY);
  try {
    if (!ciphertext.startsWith('v1.')) throw new Error();
    const bytes = decode64(ciphertext.slice(3));
    const plain = await crypto.subtle.decrypt(algorithm(groupId, provider, bytes.slice(0, 12)), key, bytes.slice(12));
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error('分组模型密钥解密失败');
  }
}

export async function getGroupModels(env, groupId) {
  const row = await env.DB.prepare(`SELECT primary_provider, lk888_model, grsai_model,
      lk888_ciphertext IS NOT NULL AS lk888,
      grsai_ciphertext IS NOT NULL AS grsai,
      metadata_ciphertext IS NOT NULL AS metadata
    FROM ews_group_models WHERE group_id = ?`).bind(groupId).first();
  return {
    primary: row?.primary_provider || 'lk888',
    models: { lk888: row?.lk888_model || defaults.lk888, grsai: row?.grsai_model || defaults.grsai },
    configured: Object.fromEntries(providers.map(name => [name, Boolean(row?.[name])])),
  };
}

class InputError extends Error {}

export async function saveGroupModels(env, groupId, { primary, keys = {}, models = {} }) {
  if (primary !== undefined && !['lk888', 'grsai'].includes(primary)) throw new InputError('主渠道无效');
  if (!validObject(models) || Object.entries(models).some(([name, value]) =>
    !Object.hasOwn(defaults, name) || typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))) {
    throw new InputError('图片模型名须由字母或数字开头，仅允许字母、数字、点、下划线和连字符，最多 128 个字符');
  }
  if (!validObject(keys) || Object.keys(keys).some(name => !providers.includes(name))) {
    throw new InputError('模型渠道无效');
  }
  const encrypted = {};
  for (const [name, value] of Object.entries(keys)) {
    if (typeof value !== 'string' || value.length > 4096 || /[\r\n]/.test(value)) throw new InputError('模型密钥格式无效');
    const secret = value.trim();
    if (secret) encrypted[name] = await encryptGroupKey(env.GROUP_MODEL_MASTER_KEY, groupId, name, secret);
  }
  if (primary !== undefined || Object.keys(encrypted).length || Object.keys(models).length) {
    // 只替换此次明确提交的字段，避免并发编辑不同渠道时丢失其他渠道的配置。
    await env.DB.prepare(`INSERT INTO ews_group_models
        (group_id, primary_provider, lk888_ciphertext, grsai_ciphertext, metadata_ciphertext, lk888_model, grsai_model)
      VALUES (?, COALESCE(?, 'lk888'), ?, ?, ?, ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET
        primary_provider = COALESCE(?, primary_provider),
        lk888_model = COALESCE(?, lk888_model),
        grsai_model = COALESCE(?, grsai_model),
        lk888_ciphertext = COALESCE(excluded.lk888_ciphertext, lk888_ciphertext),
        grsai_ciphertext = COALESCE(excluded.grsai_ciphertext, grsai_ciphertext),
        metadata_ciphertext = COALESCE(excluded.metadata_ciphertext, metadata_ciphertext),
        updated_at = unixepoch()`)
      .bind(groupId, primary ?? null, encrypted.lk888 ?? null, encrypted.grsai ?? null, encrypted.metadata ?? null,
        models.lk888 ?? defaults.lk888, models.grsai ?? defaults.grsai, primary ?? null, models.lk888 ?? null, models.grsai ?? null).run();
  }
  return getGroupModels(env, groupId);
}

export async function handleGroupModels(request, env, { json, error, parseBody }) {
  const { groupId, response } = await resolveGroupScope(request, env, error);
  if (response) return response;
  if (!['GET', 'PUT'].includes(request.method)) return error('不支持的请求方法', 405);
  const body = request.method === 'PUT' ? await parseBody(request).catch(() => null) : null;
  if (request.method === 'PUT') {
    if (!validObject(body) || (body.keys === undefined && body.primary === undefined && body.models === undefined)) return error('缺少模型配置');
    if (body.group_id !== undefined && body.group_id !== groupId) return error('分组参数不一致', 403);
  }
  try {
    const settings = body ? await saveGroupModels(env, groupId, body) : await getGroupModels(env, groupId);
    return json({ success: true, group_id: groupId, ...settings });
  } catch (err) {
    if (err instanceof InputError) return error(err.message);
    return error('模型配置读写失败，请检查服务端密钥与数据库配置', 500);
  }
}
