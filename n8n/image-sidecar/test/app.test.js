import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { requestUploadTicket, sendWorkerCallback } from '../src/worker-api.js';

const config = {
  logLevel: 'silent',
  maxQueueDepth: 100,
  serviceSecret: 'test-secret',
  sourceHostAllowlist: [],
  ticketOrigin: 'https://ewsz.langaj.cc',
};

const payload = {
  source_url: 'https://oss.langaj.cc/ews/task/image.jpg',
  ticket_url: 'https://ewsz.langaj.cc/api/internal/r2-upload-ticket',
  callback_secret: 'test-secret',
  task_id: 'task',
  plan_id: 'plan',
  sub_task_id: 'subtask',
  set_index: 0,
  image_type: 'main',
  image_position: 1,
};

function fakeQueue() {
  const jobs = new Map();
  const added = [];
  return {
    added,
    jobs,
    async getJobCounts() { return { waiting: jobs.size, active: 0, delayed: 0, prioritized: 0 }; },
    async getJob(jobId) { return jobs.get(jobId) || null; },
    async add(_, data, options) {
      const job = {
        id: options.jobId,
        data,
        progress: 0,
        attemptsMade: 0,
        returnvalue: null,
        failedReason: '',
        state: 'waiting',
        async getState() { return this.state; },
        async remove() { jobs.delete(this.id); },
      };
      jobs.set(job.id, job);
      added.push(job);
      return job;
    },
  };
}

test('重复活动任务不重复入队', async () => {
  const queue = fakeQueue();
  const app = buildApp({ config, queue, redis: { ping: async () => 'PONG' } });
  const first = await app.inject({ method: 'POST', url: '/v1/image-jobs', payload });
  const second = await app.inject({ method: 'POST', url: '/v1/image-jobs', payload });
  assert.equal(first.statusCode, 202);
  assert.equal(second.statusCode, 202);
  assert.equal(second.json().duplicate, true);
  assert.equal(queue.added.length, 1);
  await app.close();
});

test('已完成任务重复提交时只重放callback', async () => {
  const queue = fakeQueue();
  const app = buildApp({ config, queue, redis: { ping: async () => 'PONG' } });
  const first = await app.inject({ method: 'POST', url: '/v1/image-jobs', payload });
  const completed = queue.jobs.get(first.json().job_id);
  completed.state = 'completed';
  completed.returnvalue = { success: true };
  completed.data.upload_result = { r2_key: 'ews/task/image.jpg', size_bytes: 1000, sha256: 'abc', content_type: 'image/jpeg' };
  const replay = await app.inject({ method: 'POST', url: '/v1/image-jobs', payload });
  assert.equal(replay.statusCode, 202);
  assert.equal(replay.json().callback_replay, true);
  assert.equal(queue.added.length, 2);
  assert.equal(queue.added[1].data.upload_result.r2_key, 'ews/task/image.jpg');
  await app.close();
});

test('工作流令牌与分组回调密钥分开校验，仅授予提交任务权限', async t => {
  const queue = fakeQueue();
  const settings = loadConfig({ IMAGE_SERVICE_SECRET: 'test-secret', WORKFLOW_SERVICE_TOKEN: 'worker-example', LOG_LEVEL: 'silent' });
  const app = buildApp({ config: settings, queue, redis: {} });
  t.after(() => app.close());
  const request = { method: 'POST', url: '/v1/image-jobs' };
  const group = { ...payload, callback_secret: 'group-example', workflow_attempt: 0 };
  const headers = { authorization: 'Bearer worker-example' };
  const submit = async (data, headers) => (await app.inject({ ...request, payload: data, headers })).statusCode;
  assert.equal(await submit(group), 401);
  for (const authorization of ['Bearer bad', 'Basic worker-example', 'worker-example', '']) {
    assert.equal(await submit(payload, { authorization }), 401);
  }
  assert.equal((await app.inject({ method: 'GET', url: '/v1/stats', headers })).statusCode, 401);
  for (const workflow_attempt of [-1, 0.5, '1', null]) {
    assert.equal(await submit({ ...group, workflow_attempt }, headers), 400);
  }
  assert.equal(await submit({ ...group, callback_secret: undefined }, headers), 400);
  assert.equal(await submit(group, headers), 202);
  assert.deepEqual(queue.added[0].data, group);
  assert.equal(await submit({ ...payload, plan_id: 'legacy' }), 202);
  assert.deepEqual(queue.added[1].data, { ...payload, plan_id: 'legacy' });
});

test('未配置工作流令牌时只按旧密钥认证', async t => {
  const queue = fakeQueue();
  const app = buildApp({ config, queue, redis: {} });
  t.after(() => app.close());
  const request = { method: 'POST', url: '/v1/image-jobs', headers: { authorization: 'Bearer worker-example' } };
  assert.equal((await app.inject({ ...request, payload: { ...payload, callback_secret: 'other' } })).statusCode, 401);
  assert.equal((await app.inject({ ...request, payload })).statusCode, 202);
});

test('上传票据、成功和失败回调均透传分组密钥和工作流重试次数', async t => {
  const settings = loadConfig({ IMAGE_SERVICE_SECRET: 'test-secret', WORKFLOW_SERVICE_TOKEN: 'worker-example' });
  const group = { ...payload, callback_secret: 'group-example', workflow_attempt: 2 };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url: String(url), init });
    return Response.json({ success: true, upload_url: 'https://example.org/upload', r2_key: 'ews/image.jpg' });
  });
  await requestUploadTicket(group, Buffer.from('image'), 'hash', settings);
  await sendWorkerCallback(group, { r2_key: 'ews/image.jpg' }, settings);
  await sendWorkerCallback(group, { error: '图片处理失败', retryable: true }, settings);
  assert.deepEqual(requests.map(item => item.url), [payload.ticket_url, config.ticketOrigin + '/api/callback', config.ticketOrigin + '/api/callback']);
  for (const { init } of requests) {
    const body = JSON.parse(init.body);
    assert.equal(body.callback_secret, 'group-example');
    assert.equal(body.workflow_attempt, 2);
    assert.equal(JSON.stringify(init).includes('worker-example'), false);
  }
});
