import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { runImageWorkflow } from '../image-workflow/run.js';
import { saveGroupModels } from '../src/group-models.js';

class NonRetryableError extends Error {}
const imageUrl = 'https://output.example/finished.png';
const imageBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const success = { is_final: true, state: 'success', result_url: imageUrl };
const grsaiSuccess = { status: 'succeeded', results: [{ url: imageUrl }] };
const keys = { lk888: 'opaque-lk888-token', grsai: 'opaque-grsai-token', metadata: 'opaque-metadata-token' };

async function setup(t, respond, settings = { keys }) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE ews_jst_push_plans (id TEXT, task_id TEXT, retry_count INTEGER, status TEXT, processing_at TEXT, updated_at TEXT);
    CREATE TABLE ews_groups (id TEXT PRIMARY KEY);
    INSERT INTO ews_groups VALUES ('group-a'),('group-b');
    CREATE TABLE ews_tasks (id TEXT PRIMARY KEY, group_id TEXT, platform TEXT);
    INSERT INTO ews_tasks VALUES ('task','group-a','shopee');
    CREATE TABLE ews_shopee_push_plans (id TEXT, task_id TEXT, retry_count INTEGER, status TEXT, processing_at TEXT, updated_at TEXT, webhook_type TEXT);
    INSERT INTO ews_shopee_push_plans VALUES ('plan','task',0,'processing','','','sub_2');
  `);
  db.exec(readFileSync(new URL('../migrations/0019_image_workflows.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0021_group_models.sql', import.meta.url), 'utf8'));
  db.exec(readFileSync(new URL('../migrations/0022_group_model_names.sql', import.meta.url), 'utf8'));
  db.exec(`INSERT INTO prompts(prompt_key,version,content,is_active)
    VALUES ('system',3,'规则',1),('sub_2',4,'场景',1),('sub_2',5,'停用',0)`);
  const objects = new Map();
  const env = {
    GROUP_MODEL_MASTER_KEY: btoa('a'.repeat(32)),
    GRSAI_KEY: 'forbidden-global', BACKUP_KEY: 'forbidden-global', DEEPSEEK_KEY: 'forbidden-global',
    R2: {
      async put(key, value, options) {
        objects.set(key, { bytes: new Uint8Array(value.slice(0)), ...options });
      },
      async head(key) {
        const object = objects.get(key);
        return object && { size: object.bytes.byteLength, httpMetadata: object.httpMetadata, customMetadata: object.customMetadata };
      },
      async delete(key) { objects.delete(key); },
    },
    DB: {
      prepare(sql) {
        const stmt = db.prepare(sql);
        return { bind: (...args) => ({ first: () => stmt.get(...args), run: () => stmt.columns().length
          ? { results: stmt.all(...args) } : { meta: stmt.run(...args) } }) };
      },
      batch: statements => statements.map(stmt => stmt.run()),
    },
  };
  await saveGroupModels(env, 'group-a', settings);
  const payload = {
    plan_id: 'plan', task_id: 'task', sub_task_id: 'sub', set_index: 1, attempt: 0,
    workflow_type: 'sub_2', platform: 'shopee', image_type: 'sub', image_position: 2,
    reference_image: 'https://input.example/image.jpg',
    callback_url: 'https://worker.example/api/callback', callback_secret: 'private-callback',
  };
  const calls = [], callbacks = [], sleeps = [], steps = [], outputs = [];
  const fetch = async (url, init) => {
    const kind = url === payload.callback_url ? 'callback'
      : url === imageUrl ? 'imageDownload'
      : (url.includes('grsai') ? 'grsai' : url.includes('lk888') ? 'lk888' : 'title') +
        (init.method === 'POST' ? 'Submit' : 'Poll');
    calls.push({ kind, url, init });
    if (kind === 'callback') callbacks.push(JSON.parse(init.body));
    if (kind === 'imageDownload') {
      const answer = await respond(kind, calls.filter(call => call.kind === kind).length, env);
      if (answer instanceof Response) return answer;
      return new Response(imageBytes, {
        status: 200, headers: { 'content-type': 'image/png', 'content-length': String(imageBytes.byteLength) },
      });
    }
    const answer = await respond(kind, calls.filter(call => call.kind === kind).length, env);
    if (answer instanceof Response) return answer;
    return Response.json(answer ?? (kind === 'callback' ? { success: true, queued: true } : {}));
  };
  const run = (override = {}) => {
    const names = new Set();
    const step = {
      async sleep(name, delay) {
        assert.equal(delay, '10 seconds');
        assert.ok(!names.has(name));
        names.add(name);
        sleeps.push(name);
      },
      async do(name, config, fn) {
        if (!fn) { fn = config; config = { retries: { limit: 5 } }; }
        assert.ok(!names.has(name));
        names.add(name);
        for (let attempt = 1; ; attempt++) {
          steps.push({ name, config, attempt });
          try {
            const output = structuredClone(await fn({ attempt }));
            outputs.push(output);
            return output;
          }
          catch (err) {
            if (err instanceof NonRetryableError) throw new Error('NonRetryableError: ' + err.message);
            if (attempt > config.retries.limit) throw err;
          }
        }
      },
    };
    return runImageWorkflow({ ...payload, ...override }, step, env, { fetch, NonRetryableError });
  };
  const job = (provider = 'lk888') => db.prepare('SELECT * FROM image_jobs WHERE provider=?').get(provider);
  return { run, db, calls, callbacks, sleeps, steps, job, outputs, env, objects };
}

test('primary poll and callback retry independently, with active prompt versions and a replayable result', async t => {
  const f = await setup(t, (kind, n) => {
    if (kind === 'lk888Submit') return { data: { id: 'p/1' } };
    if (kind === 'lk888Poll') return n === 1 ? new Response(null, { status: 503 }) : success;
    if (kind === 'callback' && n === 1) return new Response(null, { status: 503 });
  });
  assert.equal((await f.run()).status, 'succeeded');
  assert.deepEqual(f.calls.map(c => c.kind), ['lk888Submit', 'lk888Poll', 'lk888Poll', 'imageDownload', 'callback', 'callback']);
  assert.equal(JSON.parse(f.calls[0].init.body).prompt, '规则\n场景\n');
  assert.equal(f.calls[0].init.headers.get('Idempotency-Key'), 'plan-0-lk888');
  assert.ok(f.calls.filter(call => call.kind !== 'imageDownload').every(call => call.init.redirect === 'manual'));
  assert.ok(f.calls[1].url.endsWith('p%2F1'));
  assert.deepEqual(f.sleeps, ['poll-wait-primary-0']);
  assert.equal(f.job().grsai_task_id, 'p/1');
  assert.equal(f.job().status, 'succeeded');
  assert.equal(f.job().result_json.includes('private-callback'), false);
  const stored = JSON.parse(f.job().result_json);
  assert.equal(stored.plan_id, 'plan');
  assert.equal(stored.r2_key, 'ews/task/sub/sub_2_plan.png');
  assert.equal(stored.content_type, 'image/png');
  assert.equal(stored.size_bytes, imageBytes.byteLength);
  assert.match(stored.sha256, /^[a-f0-9]{64}$/);
  assert.equal(stored.image_url, undefined);
  assert.equal(stored.workflow_attempt, 0);
  assert.deepEqual(stored.prompt_version, { system: 3, position: 4 });
  assert.deepEqual(f.callbacks[0], { ...stored, callback_secret: 'private-callback' });
  assert.deepEqual(f.callbacks[0], f.callbacks[1]);
  assert.equal((await f.run()).status, 'succeeded');
  assert.equal(f.calls.filter(c => c.kind === 'lk888Submit').length, 1);
});

test('failed primary switches to backup, updates the active plan and polls the backup task id', async t => {
  const f = await setup(t, (kind, n) => {
    if (kind === 'lk888Submit') return { id: 'p' };
    if (kind === 'lk888Poll') return { state: 'failed', is_final: true };
    if (kind === 'grsaiSubmit') return { code: 200, data: { task_id: 123 } };
    if (kind === 'grsaiPoll') return n === 1 ? { status: 'running' } : grsaiSuccess;
  });
  assert.equal((await f.run()).provider, 'grsai');
  assert.deepEqual(f.sleeps, ['poll-wait-primary-0', 'poll-wait-backup-0', 'poll-wait-backup-1']);
  assert.equal(f.job().status, 'failed');
  assert.equal(f.job('grsai').status, 'succeeded');
  assert.equal(f.job('grsai').grsai_task_id, '123');
  assert.equal(f.callbacks.length, 1);
  assert.equal(f.callbacks[0].r2_key, 'ews/task/sub/sub_2_plan.png');
  assert.equal(f.callbacks[0].content_type, 'image/png');
  assert.equal(f.objects.get(f.callbacks[0].r2_key).bytes.byteLength, imageBytes.byteLength);
  assert.ok(f.db.prepare('SELECT processing_at FROM ews_shopee_push_plans').get().processing_at);
});

test('both providers time out after 90 sleeps each and emit one retryable failure', async t => {
  const f = await setup(t, kind => kind.endsWith('Submit') ? { task_id: 'job' } : undefined);
  assert.equal((await f.run()).status, 'failed');
  assert.equal(f.sleeps.length, 180);
  assert.equal(f.sleeps[89], 'poll-wait-primary-89');
  assert.equal(f.sleeps[179], 'poll-wait-backup-89');
  assert.equal(f.callbacks.length, 1);
  assert.equal(f.callbacks[0].retryable, true);
  assert.match(f.callbacks[0].error, /backup timed out after 900s/);
  assert.match(f.job().result_json, /primary timed out after 900s/);
  assert.equal(f.steps.at(-1).name, 'callback failure');
});

test('concurrent duplicate plans and ambiguous POST failures cannot trigger a second charge', async t => {
  const f = await setup(t, kind => {
    if (kind === 'lk888Submit') throw new Error('lost response');
  });
  await Promise.all([f.run(), f.run()]);
  await f.run();
  assert.equal(f.calls.filter(c => c.kind.endsWith('Submit')).length, 1);
  assert.equal(f.job().status, 'unknown');
  assert.equal(f.callbacks[0].retryable, false);
});

test('explicit throttling can be retried, while authorization failures stop immediately', async t => {
  const f = await setup(t, (kind, n) => {
    if (kind === 'lk888Submit') return new Response(null, { status: n === 1 ? 429 : 403 });
  });
  assert.equal((await f.run()).status, 'failed');
  assert.deepEqual(f.calls.map(c => c.kind), ['lk888Submit', 'lk888Submit', 'callback']);
  assert.equal(f.callbacks[0].retryable, false);
  assert.match(f.callbacks[0].error, /403/);
});

test('D1 prompt failure falls back to code defaults, with no resubmission of an existing job', async t => {
  const f = await setup(t, kind => kind === 'lk888Poll' ? success : undefined);
  f.db.exec("DROP TABLE prompts; INSERT INTO image_jobs VALUES ('plan',0,'backup','p','pending',NULL,1,1)");
  await f.run();
  assert.deepEqual(f.calls.map(c => c.kind), ['lk888Poll', 'imageDownload', 'callback']);
  assert.deepEqual(f.callbacks[0].prompt_version, { system: 0, position: 0 });
});

test('a stale retry cannot refresh a newer plan or switch to backup', async t => {
  const f = await setup(t, () => {
    f.db.exec('UPDATE ews_shopee_push_plans SET retry_count=1');
    return { code: 500, message: '任务创建失败' };
  });
  assert.equal((await f.run()).status, 'stale');
  assert.deepEqual(f.calls.map(c => c.kind), ['lk888Submit']);
  assert.equal(f.db.prepare('SELECT processing_at FROM ews_shopee_push_plans').get().processing_at, '');
});

test('old, cancelled and mismatched plans cannot reserve a job or send any POST', async t => {
  const f = await setup(t, () => success);
  f.db.exec('UPDATE ews_shopee_push_plans SET retry_count=1');
  assert.equal((await f.run()).status, 'stale');
  assert.equal((await f.run({ attempt: 1, task_id: 'other' })).status, 'stale');
  assert.equal((await f.run({ platform: 'jst' })).status, 'stale');
  f.db.exec("UPDATE ews_shopee_push_plans SET status='failed'");
  assert.equal((await f.run({ attempt: 1 })).status, 'stale');
  assert.equal(f.job(), undefined);
  assert.equal(f.calls.length, 0);
  f.db.exec("INSERT INTO ews_jst_push_plans VALUES ('plan','task',1,'processing','','')");
  assert.equal((await f.run({ platform: 'jst', attempt: 1 })).status, 'stale');
  f.db.exec("UPDATE ews_shopee_push_plans SET status='processing'; UPDATE ews_tasks SET platform='jst'");
  assert.equal((await f.run({ attempt: 1 })).status, 'stale');
  assert.equal(f.calls.length, 0);
});

test('title generation delivers validated metadata without any image submissions or sleeps', async t => {
  const products = [{ sub_task_id: 'sub', product_name: 'Title for test', product_description: 'Text '.repeat(25).trim() }];
  const f = await setup(t, kind => kind === 'titleSubmit' ? { choices: [{ message: { content: JSON.stringify({ products }) } }] } : undefined);
  f.db.exec("UPDATE ews_shopee_push_plans SET webhook_type='title'");
  const result = await f.run({
    workflow_type: 'title', product_type: 'single', source_brief: 'A small white container.',
    sub_task_count: 1, sub_tasks: [{ sub_task_id: 'sub' }],
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(f.calls.map(c => c.kind), ['titleSubmit', 'callback']);
  assert.deepEqual(f.callbacks[0].products, products);
  assert.equal(f.job('metadata').status, 'succeeded');
  assert.equal(f.sleeps.length, 0);
});

test('group, prompt and model resolve from the task, ignoring caller overrides and global keys', async t => {
  const f = await setup(t, kind => kind === 'lk888Submit' ? { data: [{ url: imageUrl }] } : undefined,
    { keys: { lk888: keys.lk888 }, models: { lk888: 'tt-image-2.6' } });
  await saveGroupModels(f.env, 'group-b', { keys: { grsai: 'wrong-group-key' }, primary: 'grsai' });
  f.db.exec(`INSERT INTO ews_group_prompts(group_id,prompt_key,version,content,is_active)
    VALUES ('group-a','system',2,'分组提示词',1),('group-b','sub_2',9,'其他分组',1)`);
  const result = await f.run({ group_id: 'group-b', primary: 'grsai', model: 'wrong-model' });
  assert.equal(result.provider, 'lk888');
  assert.equal(f.calls[0].init.headers.get('Authorization'), 'Bearer ' + keys.lk888);
  const body = JSON.parse(f.calls[0].init.body);
  assert.equal(body.prompt, '分组提示词\n场景\n');
  assert.equal(body.model, 'tt-image-2.6');
  assert.deepEqual(f.callbacks[0].prompt_version, { system: 2, position: 4 });
  assert.deepEqual(f.calls.map(c => c.kind), ['lk888Submit', 'imageDownload', 'callback']);
});

test('a group without image credentials cannot use global keys or the metadata credential', async t => {
  const f = await setup(t, () => undefined, { keys: { metadata: keys.metadata } });
  assert.equal((await f.run()).status, 'failed');
  assert.deepEqual(f.calls.map(c => c.kind), ['callback']);
  assert.equal(f.callbacks[0].retryable, false);
});

test('group can reverse provider order and choose a model per provider', async t => {
  const f = await setup(t, kind => {
    if (kind === 'grsaiSubmit') return { status: 'failed' };
    if (kind === 'lk888Submit') return { data: [{ url: imageUrl }] };
  }, { keys, primary: 'grsai', models: { grsai: 'custom-grsai', lk888: 'gpt-image-2' } });
  assert.equal((await f.run()).status, 'succeeded');
  assert.deepEqual(f.calls.map(c => c.kind), ['grsaiSubmit', 'lk888Submit', 'imageDownload', 'callback']);
  assert.equal(JSON.parse(f.calls[0].init.body).model, 'custom-grsai');
  assert.equal(JSON.parse(f.calls[1].init.body).params.resolution, '1K');
});

test('only explicit 500 creation failures can switch channels and raw errors never leave the step', async t => {
  for (const message of ['任务创建失败', '余额不足', 'gateway timeout']) {
    const f = await setup(t, kind => {
      if (kind === 'lk888Submit') return Response.json({
        code: 500, error: message + ' Bearer ' + keys.lk888,
      }, { status: 500 });
      if (kind === 'grsaiSubmit') return grsaiSuccess;
    });
    await f.run();
    const ambiguous = message === 'gateway timeout';
    assert.deepEqual(f.calls.map(c => c.kind), ambiguous ? ['lk888Submit', 'callback'] : ['lk888Submit', 'grsaiSubmit', 'imageDownload', 'callback']);
    assert.equal(f.job().status, ambiguous ? 'unknown' : 'failed');
    const stored = JSON.stringify([f.outputs, f.callbacks, f.job(), f.job('grsai')]);
    for (const secret of Object.values(keys)) assert.equal(stored.includes(secret), false);
  }
});

test('rotating a group key between submission and poll does not switch credentials or submit again', async t => {
  const f = await setup(t, async (kind, n, env) => {
    if (kind === 'lk888Submit') {
      await saveGroupModels(env, 'group-a', { keys: { lk888: 'replacement-token' }, primary: 'grsai' });
      return { data: { 任务ids: [99] } };
    }
    if (kind === 'lk888Poll') return success;
  });
  assert.equal((await f.run()).status, 'succeeded');
  assert.deepEqual(f.calls.map(c => c.kind), ['lk888Submit', 'lk888Poll', 'imageDownload', 'callback']);
  assert.equal(f.calls[1].init.headers.Authorization, 'Bearer ' + keys.lk888);
  assert.equal(JSON.stringify(f.outputs).includes(keys.lk888), false);
  assert.equal(f.job().grsai_task_id, '99');
});

test('a copied pending job with replaced credentials cannot be silently resubmitted', async t => {
  const f = await setup(t, () => undefined, { keys, primary: 'grsai' });
  f.db.exec(`UPDATE ews_shopee_push_plans SET retry_count=1;
    INSERT INTO image_jobs VALUES ('plan',1,'lk888','job','pending','{"fingerprint":"old"}',1,1)`);
  await f.run({ attempt: 1 });
  assert.deepEqual(f.calls.map(c => c.kind), ['callback']);
  assert.equal(f.job().status, 'unknown');
  assert.equal(f.callbacks[0].retryable, false);
});

test('original image archive failure stops without resubmitting the paid model or switching channels', async t => {
  const f = await setup(t, (kind) => {
    if (kind === 'lk888Submit') return { task_id: 'accepted' };
    if (kind === 'lk888Poll') return success;
    if (kind === 'imageDownload') return new Response(null, { status: 502 });
  });
  assert.equal((await f.run()).status, 'failed');
  assert.deepEqual(f.calls.map(call => call.kind).filter((kind, index, all) => kind !== 'imageDownload' || all.indexOf(kind) === index),
    ['lk888Submit', 'lk888Poll', 'imageDownload', 'callback']);
  assert.equal(f.calls.filter(call => call.kind === 'imageDownload').length, 6);
  assert.equal(f.calls.some(call => call.kind === 'grsaiSubmit'), false);
  assert.match(f.callbacks[0].error, /模型原始图片保存失败/);
  assert.equal(f.callbacks[0].retryable, false);
  assert.equal(f.objects.size, 0);
});

test('a D1 failure while saving the task id never reruns paid submission or starts the other channel', async t => {
  const f = await setup(t, kind => kind === 'lk888Submit' ? { task_id: 'accepted' } : undefined);
  f.db.exec(`CREATE TRIGGER reject_pending BEFORE UPDATE OF status ON image_jobs
    WHEN NEW.status='pending' BEGIN SELECT RAISE(ABORT,'D1 offline'); END`);
  await assert.rejects(f.run(), /D1 offline/);
  await f.run();
  assert.deepEqual(f.calls.map(c => c.kind), ['lk888Submit']);
  assert.equal(f.job().status, 'submitting');
});
