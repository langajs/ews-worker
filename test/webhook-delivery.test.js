import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createImageWorkflow, enqueueSidecar } from '../src/workflow-dispatch.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workerSource = fs.readFileSync(path.join(root, 'src/index.js'), 'utf8');
const wranglerSource = fs.readFileSync(path.join(root, 'wrangler.toml'), 'utf8');

test('queue delivery claims an attempt and uses the workflow binding without a webhook', () => {
  assert.doesNotMatch(workerSource, /pushToWebhook|config\.n8n_\w+_webhook/);
  assert.match(workerSource, /await createImageWorkflow\(/);
  assert.match(wranglerSource, /binding = "IMAGE_WORKFLOW"[\s\S]+script_name = "image-workflow"/);
  assert.match(wranglerSource, /binding = "IMAGE_SIDECAR"/);
  assert.match(workerSource, /kind: 'push_plan_dispatch'/);
  assert.match(workerSource, /await env\.PUSH_DISPATCH_EVENTS\.send\(/);
  assert.match(workerSource, /dispatch_started_at: dispatchClaim\.processing_at/);
  assert.match(workerSource, /if \(item\.kind === 'push_plan_dispatch'\)/);
  assert.match(workerSource,
    /SET status='processing',[\s\S]*?status='dispatching' AND processing_at=\? AND retry_count=\?/);
  assert.match(workerSource, /if \(d1Changes\(claimed\) > 0\) await dispatchPushPlan/);
  assert.match(workerSource,
    /SET status='processing', processing_at=datetime\('now'\)[\s\S]*?status='processing' AND processing_at=\? AND retry_count=\?/);
  assert.doesNotMatch(workerSource, /ctx\.waitUntil\(dispatchPushPlan\(/);
  assert.match(wranglerSource, /binding = "PUSH_DISPATCH_EVENTS"\s+queue = "ews-push-dispatch-events"/);
  assert.match(wranglerSource, /queue = "ews-push-dispatch-events"[\s\S]*?max_batch_size = 1[\s\S]*?max_concurrency = 20/);
});

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE ews_shopee_push_plans (id TEXT); CREATE TABLE ews_jst_push_plans (id TEXT)');
  db.exec(fs.readFileSync(path.join(root, 'migrations/0019_image_workflows.sql'), 'utf8'));
  const plan = {
    id: 'plan', task_id: 'task', webhook_type: 'sub_2', retry_count: 0,
    payload: JSON.stringify({ task_id: 'task', plan_id: 'plan', workflow_type: 'sub_2', callback_secret: 'group',
      callback_url: 'https://untrusted.invalid', sub_task_id: 'set', image_type: 'sub', image_position: 2 }),
  };
  const instances = new Map();
  const env = {
    CALLBACK_ORIGIN: 'https://ewsz.langaj.cc',
    DB: { prepare: sql => ({ bind: (...args) => ({
      first: async () => db.prepare(sql).get(...args), run: async () => db.prepare(sql).run(...args),
    }) }) },
    IMAGE_WORKFLOW: {
      async create({ id, params }) {
        if (instances.has(id)) throw new Error('duplicate');
        instances.set(id, params);
        return { id };
      },
      async get(id) {
        if (!instances.has(id)) throw new Error('missing');
        return { status: async () => ({ status: 'running' }) };
      },
    },
  };
  const dispatch = (replay, secret = 'group') => createImageWorkflow(env, 'shopee', plan, secret, replay);
  return { db, env, plan, dispatch, instances };
}

test('same plan concurrently returns HTTP 202 for a single instance and pins the callback origin', async () => {
  const { dispatch, instances } = fixture();
  await assert.rejects(dispatch(null, 'wrong'), { retryable: false });
  assert.equal(instances.size, 0);
  for (const res of await Promise.all([dispatch(), dispatch()])) {
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { success: true, status: 'accepted', plan_id: 'plan', workflow_instance_id: 'plan-0' });
  }
  assert.equal(instances.size, 1);
  assert.equal(instances.get('plan-0').callback_url, 'https://ewsz.langaj.cc/api/callback');
});

test('timeout replays success or permanent failure, blocks uncertain POST, and resumes pending task ID', async () => {
  for (const status of ['succeeded','failed','unknown','pending']) {
    const { dispatch, db, plan, instances } = fixture();
    const result = status === 'succeeded' ? { image_url: 'https://example.org/1.jpg' } : { retryable: false };
    db.prepare("INSERT INTO image_jobs VALUES ('plan',0,'grsai','external',?,?,1,1)").run(status, JSON.stringify(result));
    plan.retry_count = 1;
    const replays = [];
    const call = dispatch(body => replays.push(body));
    if (status === 'unknown') await assert.rejects(call, { retryable: false });
    else await call;
    if (status === 'pending') {
      assert.equal(instances.size, 1);
      assert.equal(db.prepare('SELECT grsai_task_id FROM image_jobs WHERE attempt=1').get().grsai_task_id, 'external');
    } else {
      assert.equal(instances.size, 0);
      if (status !== 'unknown') assert.deepEqual(replays, [{ ...result, workflow_attempt: 1, callback_secret: 'group' }]);
    }
  }
});

test('sidecar transport authenticates independently and requires durable acknowledgement', async () => {
  const { env, plan } = fixture();
  env.WORKFLOW_SERVICE_TOKEN = 'transport';
  const body = { ...JSON.parse(plan.payload), image_url: 'https://example.org/1.jpg', workflow_attempt: 0 };
  env.IMAGE_SIDECAR = { async fetch(url, init) {
    assert.equal(url, 'http://ews-image-sidecar:3000/v1/image-jobs');
    assert.equal(init.headers.Authorization, 'Bearer transport');
    const job = JSON.parse(init.body);
    assert.equal(job.callback_secret, 'group');
    assert.equal(job.source_url, body.image_url);
    assert.equal(job.ticket_url, 'https://ewsz.langaj.cc/api/internal/r2-upload-ticket');
    return Response.json({ success: true, duplicate: true, job_id: 'job' }, { status: 202 });
  } };
  assert.equal((await enqueueSidecar(env, body, 'group')).job_id, 'job');
  for (const status of [403,429,503,200]) {
    env.IMAGE_SIDECAR.fetch = async () => new Response(null, { status });
    await assert.rejects(enqueueSidecar(env, body, 'group'), { permanent: status === 403 });
  }
});
