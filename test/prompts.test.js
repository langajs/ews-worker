import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  encryptGroupKey, handleGroupModels, readGroupCiphertext, readGroupKey, saveGroupModels,
} from '../src/group-models.js';
import { handlePrompts } from '../src/prompts.js';

const admin = { username: 'admin', role: 'admin' };
const manager = { username: 'manager', role: 'group_admin', group_id: 'team', platform_access: 'jst' };
const helpers = {
  json: data => ({ status: 200, ...data }),
  error: (error, status = 400) => ({ status, error }),
  parseBody: request => request.json(),
};

function setup(t, handler = handlePrompts) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE ews_groups(id TEXT PRIMARY KEY);
    INSERT INTO ews_groups VALUES ('default'), ('team');
    CREATE TABLE prompts (
      prompt_key TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL,
      is_active INTEGER NOT NULL, updated_at INTEGER DEFAULT (unixepoch()), UNIQUE(prompt_key, version)
    );
    CREATE UNIQUE INDEX one_active ON prompts(prompt_key) WHERE is_active = 1;
    INSERT INTO prompts(prompt_key, version, content, is_active) VALUES
      ('system', 1, '旧系统提示词', 0), ('system', 2, '通用规则', 1), ('sub_2', 1, '场景 A', 1), ('jst_main', 1, '聚水潭', 1);
  `);
  const migration = readFileSync(new URL('../migrations/0021_group_models.sql', import.meta.url), 'utf8');
  db.exec(migration);
  db.exec(migration);
  db.exec(readFileSync(new URL('../migrations/0022_group_model_names.sql', import.meta.url), 'utf8'));
  const env = { GROUP_MODEL_MASTER_KEY: btoa('a'.repeat(32)), DB: {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...args) {
          return {
            all: () => ({ results: statement.all(...args) }),
            first: () => statement.get(...args) || null,
            run: () => statement.run(...args),
          };
        },
        all() { return this.bind().all(); },
      };
    },
    batch(statements) {
      return statements.map(s => s.all());
    },
  } };
  const call = (method = 'GET', data = {}, auth = admin, groupId) => {
    const url = new URL(handler === handlePrompts ? 'https://test.local/api/prompts' : 'https://test.local/api/group-models');
    if (method === 'GET') url.search = new URLSearchParams(data);
    if (groupId) url.searchParams.set('group_id', groupId);
    const request = method === 'GET'
      ? new Request(url)
      : new Request(url, { method, body: JSON.stringify(data) });
    request.auth = auth;
    return handler(request, env, helpers);
  };
  return Object.assign(call, { db, env });
}

test('only system admins and the group’s own admins can manage prompts and models', async t => {
  for (const handler of [handlePrompts, handleGroupModels]) {
    const call = setup(t, handler);
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      for (const auth of [{}, { role: 'user', group_id: 'team' }, { username: 'other', role: 'admin' }, { role: 'group_admin', group_id: '' }]) {
        assert.equal((await call(method, {}, auth)).status, 403);
      }
      assert.equal((await call(method, {}, manager, 'default')).status, 403);
      assert.equal((await call(method, {}, admin, 'missing')).status, 404);
    }
    assert.equal((await call('PUT', { group_id: 'default', primary: 'grsai' }, manager)).status, 403);
    assert.equal((await call('GET', {}, manager)).group_id, 'team');
    assert.equal((await call('GET', {}, admin, 'team')).group_id, 'team');
    assert.equal((await call('DELETE')).status, 405);
  }
});

test('saving and restoring prompts preserves history and advances past the latest version', async t => {
  const call = setup(t);
  const key = { prompt_key: 'sub_2' };
  assert.deepEqual((await call()).prompts.map(p => p.prompt_key), ['sub_2', 'system']);
  const content = "  第二版\n'示例'  ";
  assert.equal((await call('POST', { ...key, content, base_version: 1 })).version, 2);
  assert.equal((await call('GET', key)).prompt.content, content);
  assert.equal((await call('PUT', { ...key, version: 1, base_version: 2 })).version, 1);
  assert.equal((await call('GET', key)).prompt.content, '场景 A');
  assert.equal((await call('POST', { ...key, content: '第三版' })).version, 3);
  const previous = await call('GET', { ...key, version: 2 });
  assert.equal(previous.prompt.content, content);
  assert.deepEqual(previous.versions.map(v => [v.version, v.is_active]), [[3, 1], [2, 0], [1, 0]]);
  assert.ok(previous.versions.every(v => !('content' in v)));
  assert.equal((await call('GET', { prompt_key: 'system' })).prompt.content, '通用规则');
});

test('invalid input, stale edits and missing rollback targets keep the active version intact', async t => {
  const call = setup(t);
  const key = { prompt_key: 'system' };
  assert.equal((await call('POST', { ...key, content: '   ' })).status, 400);
  assert.equal((await call('PUT', { ...key, version: 1.5 })).status, 400);
  assert.equal((await call('POST', { prompt_key: 'other', content: 'x' })).status, 409);
  assert.equal((await call('POST', { ...key, content: '新版' })).version, 2);
  assert.equal((await call('GET', { ...key, version: 99 })).status, 404);
  assert.equal((await call('PUT', { ...key, version: 99 })).status, 409);
  assert.equal((await call('PUT', { ...key, version: 1, base_version: 1 })).status, 409);
  assert.equal((await call('POST', { ...key, content: '旧编辑', base_version: 1 })).status, 409);
  const current = await call('GET', key);
  assert.equal(current.prompt.content, '新版');
  assert.equal(current.versions.length, 2);
});

test('Shopee prompts are isolated by group, with the active global default as local version 1', async t => {
  const call = setup(t);
  const key = { prompt_key: 'system' };
  const before = await call('GET', key, manager);
  assert.equal(before.prompt.version, 1);
  assert.equal(before.prompt.content, '通用规则');
  assert.equal(before.versions.length, 1);
  assert.equal((await call('GET', { prompt_key: 'jst_main' }, manager)).status, 404);
  assert.equal((await call('POST', { prompt_key: 'jst_main', content: '越权' }, manager)).status, 409);
  assert.equal((await call('POST', { ...key, content: '本组规则', base_version: 1 }, manager)).version, 2);
  assert.equal((await call('GET', key, admin, 'team')).prompt.content, '本组规则');
  assert.equal((await call('GET', key, admin)).prompt.content, '通用规则');
  assert.equal((await call('GET', { ...key, version: 2 }, admin)).status, 404);
  assert.equal((await call('POST', { ...key, content: '其他组规则' }, admin)).version, 2);
  assert.equal((await call('PUT', { ...key, version: 1 }, manager)).version, 1);
  assert.equal((await call('GET', key, manager)).prompt.content, '通用规则');
  assert.equal((await call('GET', key, admin)).prompt.content, '其他组规则');
  assert.equal(call.db.prepare("SELECT content FROM prompts WHERE prompt_key='system' AND is_active=1").get().content, '通用规则');
  assert.throws(() => call.db.exec("UPDATE ews_group_prompts SET is_active=1 WHERE group_id='team'"), /UNIQUE/);
});

test('group keys are write-only, replaceable and not overwritten by empty fields or model updates', async t => {
  const call = setup(t, handleGroupModels);
  const initial = await call('GET', {}, manager);
  assert.equal(initial.primary, 'lk888');
  assert.deepEqual(initial.models, { lk888: 'tt-image-2', grsai: 'gpt-image-2' });
  assert.deepEqual(initial.configured, { lk888: false, grsai: false, metadata: false });
  assert.equal(await readGroupKey(call.env, 'team', 'metadata'), '');
  const keys = { lk888: 'example-lk888-key', grsai: 'example-grsai-key', metadata: 'example-metadata-key' };
  const updated = await call('PUT', { primary: 'grsai', keys }, manager);
  assert.deepEqual(updated, {
    status: 200, success: true, group_id: 'team', primary: 'grsai', models: initial.models,
    configured: { lk888: true, grsai: true, metadata: true },
  });
  assert.deepEqual(await call('GET', {}, admin, 'team'), updated);
  const stored = JSON.stringify(call.db.prepare('SELECT * FROM ews_group_models').all());
  for (const [provider, key] of Object.entries(keys)) {
    assert.ok(!stored.includes(key));
    assert.equal(await readGroupKey(call.env, 'team', provider), key);
    assert.equal(await readGroupKey(call.env, 'default', provider), '');
  }
  const snapshot = await readGroupCiphertext(call.env, 'team', 'lk888');
  const newer = await call('PUT', { keys: { lk888: 'replacement', metadata: '  ' }, models: { grsai: 'custom-1.5' } }, manager);
  assert.equal(newer.primary, 'grsai');
  assert.deepEqual(newer.models, { lk888: 'tt-image-2', grsai: 'custom-1.5' });
  assert.equal(await readGroupKey(call.env, 'team', 'lk888'), 'replacement');
  assert.equal(await readGroupKey(call.env, 'team', 'lk888', snapshot), keys.lk888);
  assert.equal(await readGroupKey(call.env, 'team', 'metadata'), keys.metadata);
  const modelOnly = await call('PUT', { models: { lk888: 'tt-image-2.6_test' } }, admin, 'team');
  assert.deepEqual(modelOnly.models, { lk888: 'tt-image-2.6_test', grsai: 'custom-1.5' });
  assert.deepEqual(modelOnly.configured, newer.configured);
  assert.equal((await call('GET', {}, admin)).primary, 'lk888');
});

test('AES-GCM authenticates group and provider, rejects tampering and uses fresh IVs', async t => {
  const { env } = setup(t, handleGroupModels);
  const encode = () => encryptGroupKey(env.GROUP_MODEL_MASTER_KEY, 'team', 'grsai', 'example');
  const a = await encode();
  assert.notEqual(a, await encode());
  assert.equal(await readGroupKey(env, 'team', 'grsai', a), 'example');
  await assert.rejects(readGroupKey(env, 'default', 'grsai', a), /解密失败/);
  await assert.rejects(readGroupKey(env, 'team', 'metadata', a), /解密失败/);
  const tampered = a.slice(0, 6) + (a[6] === 'A' ? 'B' : 'A') + a.slice(7);
  await assert.rejects(readGroupKey(env, 'team', 'grsai', tampered), /解密失败/);
  await assert.rejects(readGroupKey({ GROUP_MODEL_MASTER_KEY: btoa('b'.repeat(32)) }, 'team', 'grsai', a), /解密失败/);
  await saveGroupModels(env, 'team', { keys: { lk888: 'first' } });
  await saveGroupModels(env, 'team', { keys: { grsai: 'second' } });
  assert.equal(await readGroupKey(env, 'team', 'lk888'), 'first');
});

test('invalid model settings fail closed without modifying the group or leaking secrets', async t => {
  const call = setup(t, handleGroupModels);
  for (const body of [
    {}, { primary: 'metadata' }, { keys: { bad: 'abc' } }, { keys: { lk888: 123 } },
    { keys: { metadata: 'bad\nheader' } }, { models: { metadata: 'abc' } }, { models: { lk888: 'https://example.org' } },
    { models: { grsai: 'a'.repeat(129) } }, { models: { grsai: '' } }, { models: { lk888: '../bad' } },
  ]) {
    assert.equal((await call('PUT', body, manager)).status, 400);
  }
  call.env.GROUP_MODEL_MASTER_KEY = btoa('short');
  const result = await call('PUT', { primary: 'grsai', keys: { metadata: 'do-not-echo' } }, manager);
  assert.equal(result.status, 500);
  assert.ok(!JSON.stringify(result).includes('do-not-echo'));
  assert.equal(call.db.prepare('SELECT COUNT(*) AS n FROM ews_group_models').get().n, 0);
});
