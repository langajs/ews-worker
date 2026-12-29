import { resolveGroupScope } from './group-models.js';

const shopeeKeys = ['system', 'metadata', 'main', 'sku', 'sub_2', 'sub_3', 'sub_4', 'sub_5', 'sub_6', 'sub_7', 'sub_8', 'sub_9'];

function validVersion(value) {
  return Number.isSafeInteger(value) && value > 0;
}

// 旧 prompts 只提供当前生效的默认内容，不向其他分组暴露旧历史。按键首次保存时将默认值固化为 v1。
const defaults = `SELECT p.prompt_key, 1 AS version, p.content, 1 AS is_active, COALESCE(p.updated_at, unixepoch()) AS updated_at
  FROM prompts p WHERE p.is_active = 1
  AND p.version = (SELECT MAX(version) FROM prompts WHERE prompt_key = p.prompt_key AND is_active = 1)
  AND NOT EXISTS (SELECT 1 FROM ews_group_prompts WHERE group_id = ? AND prompt_key = p.prompt_key)`;
const available = `WITH available AS (
  SELECT prompt_key, version, content, is_active, updated_at FROM ews_group_prompts WHERE group_id = ?
  UNION ALL ${defaults}
)`;

export async function handlePrompts(request, env, { json, error, parseBody }) {
  const { groupId, response } = await resolveGroupScope(request, env, error);
  if (response) return response;
  const db = env.DB;
  if (request.method === 'GET') {
    const params = new URL(request.url).searchParams;
    const key = params.get('prompt_key');
    if (!key) {
      const { results } = await db.prepare(`${available}
        SELECT prompt_key, version, updated_at FROM available
        WHERE is_active = 1 AND prompt_key IN (${shopeeKeys.map(() => '?').join(',')}) ORDER BY prompt_key`)
        .bind(groupId, groupId, ...shopeeKeys).all();
      return json({ success: true, group_id: groupId, prompts: results });
    }
    if (!shopeeKeys.includes(key)) return error('提示词不存在', 404);
    const version = params.has('version') ? Number(params.get('version')) : null;
    if (version !== null && !validVersion(version)) return error('无效的提示词版本');
    const [history, selected] = await db.batch([
      db.prepare(`${available} SELECT version, is_active, updated_at FROM available
        WHERE prompt_key = ? ORDER BY version DESC`).bind(groupId, groupId, key),
      db.prepare(`${available} SELECT prompt_key, version, content, is_active, updated_at FROM available
        WHERE prompt_key = ? AND ((? IS NULL AND is_active = 1) OR version = ?) ORDER BY version DESC LIMIT 1`)
        .bind(groupId, groupId, key, version, version),
    ]);
    const prompt = selected.results[0];
    if (!prompt) return error('提示词或指定版本不存在', 404);
    return json({ success: true, group_id: groupId, prompt, versions: history.results });
  }

  const rollback = request.method === 'PUT';
  if (request.method !== 'POST' && !rollback) return error('不支持的请求方法', 405);
  const body = await parseBody(request).catch(() => null);
  const { prompt_key: key, base_version: base = null, version, content } = body || {};
  if (body?.group_id !== undefined && body.group_id !== groupId) return error('分组参数不一致', 403);
  if (typeof key !== 'string' || !key.trim()) return error('缺少提示词名称');
  if (!shopeeKeys.includes(key)) return error('提示词不存在或不支持该平台', 409);
  if (base !== null && !validVersion(base)) return error('无效的当前版本');
  if (rollback && !validVersion(version)) return error('无效的回滚版本');
  if (!rollback && (typeof content !== 'string' || !content.trim())) return error('提示词不能为空');

  // 默认版本、编辑基线、回滚目标及启用状态在一次 D1 batch 中处理，避免并发编辑覆盖新版本。
  const target = rollback ? version : null;
  const initialize = db.prepare(`INSERT OR IGNORE INTO ews_group_prompts
      (group_id, prompt_key, version, content, is_active, updated_at)
    SELECT ?, prompt_key, version, content, is_active, updated_at FROM (${defaults})
    WHERE prompt_key = ? AND COALESCE(?, 1) = 1 AND COALESCE(?, 1) = 1`)
    .bind(groupId, groupId, key, base, target);
  const deactivate = db.prepare(`UPDATE ews_group_prompts SET is_active = 0
    WHERE group_id = ? AND prompt_key = ? AND is_active = 1 AND (? IS NULL OR version = ?)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM ews_group_prompts WHERE group_id = ? AND prompt_key = ? AND version = ?))`)
    .bind(groupId, key, base, base, target, groupId, key, target);
  const activate = rollback
    ? db.prepare(`UPDATE ews_group_prompts SET is_active = 1 WHERE group_id = ? AND prompt_key = ? AND version = ?
        AND NOT EXISTS (SELECT 1 FROM ews_group_prompts WHERE group_id = ? AND prompt_key = ? AND is_active = 1)
        RETURNING version`).bind(groupId, key, version, groupId, key)
    : db.prepare(`INSERT INTO ews_group_prompts (group_id, prompt_key, version, content, is_active)
        SELECT ?, ?, MAX(version) + 1, ?, 1 FROM ews_group_prompts WHERE group_id = ? AND prompt_key = ?
        HAVING COUNT(*) > 0 AND MAX(is_active) = 0
        RETURNING version`).bind(groupId, key, content, groupId, key);
  const [, , result] = await db.batch([initialize, deactivate, activate]);
  const saved = result.results[0];
  if (!saved) return error('提示词版本不存在或已变更，请刷新后重试', 409);
  return json({ success: true, group_id: groupId, prompt_key: key, version: saved.version });
}
