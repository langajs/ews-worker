import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DEFAULT_PROMPTS } from '../image-workflow/defaults.js';
import {
  buildCallback, buildPollRequest, buildSubmitRequest, parsePoll, parseSubmission, prepareGeneration, promptKeys,
} from '../image-workflow/providers.js';

const ids = { task_id: 'task', plan_id: 'plan', callback_secret: 'private-example' };
const fields = { sub_task_id: 'sub', set_index: 0, image_type: 'sub', image_position: 3 };
const input = {
  ...ids, ...fields, platform: 'shopee', reference_image: 'https://example.org/ref',
  auxiliary_images: '["https://example.org/extra"]', main_description: '用户描述', detail_description: '详情',
};
const output = 'https://example.org/out';
const metadata = {
  ...ids, platform: 'shopee', workflow_type: 'title', source_brief: '这是一套带有多种颜色和尺寸的家用收纳箱',
  reference_images: [input.reference_image], sub_task_count: 1, sub_tasks: [{ sub_task_id: 's', set_index: 0 }],
  product_type: 'two', variation_name1: '颜色', variation_name2: '尺寸',
  variants: [{ id: 'a', option1: '白', option2: '大' }, { id: 'b', option1: '白', option2: '小' }],
};
const completion = result => ({ choices: [{ message: { content: '```json\n' + JSON.stringify(result) + '\n```' } }] });

test('初始化 SQL 可重复执行，提示词等于内置默认值，保留管理员启用版本', () => {
  const sql = readFileSync(new URL('../migrations/0020_seed_workflow_prompts.sql', import.meta.url), 'utf8');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE prompts(prompt_key TEXT, version INTEGER, content TEXT, is_active INTEGER, UNIQUE(prompt_key,version))');
  db.exec(sql);
  const rows = db.prepare('SELECT * FROM prompts WHERE is_active=1').all();
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.prompt_key, r.content])), DEFAULT_PROMPTS);
  assert.equal(rows.length, 17);
  db.exec("UPDATE prompts SET version=3, content='custom' WHERE prompt_key='system'");
  db.exec(sql);
  assert.deepEqual(db.prepare("SELECT content FROM prompts WHERE prompt_key='system'").all().map(r => r.content), ['custom']);
  db.close();
});

test('七个图片流程的内置提示词和参考图与原 n8n 提取节点一致，覆盖全部附图位置', () => {
  for (const [name, platform, type, positions] of [
    ['虾皮附图', 'shopee', 'sub', [2, 3, 4, 5, 6, 7, 8, 9]],
    ['虾皮主图', 'shopee', 'main', [1]], ['虾皮sku图', 'shopee', 'sku', [1]],
    ['聚水潭主图', 'jst', 'main', [1]], ['聚水潭附图', 'jst', 'sub', [2]],
    ['聚水潭详情图', 'jst', 'detail', [3]], ['聚水潭SKU图', 'jst', 'sku', [1]],
  ]) {
    const file = JSON.parse(readFileSync(new URL(`../n8n/${name}.json`, import.meta.url), 'utf8'));
    const node = (file[0] || file).nodes.find(n => n.name === '提取参数');
    const legacy = new Function('$input', node.parameters.jsCode);
    for (const pos of positions) {
      const body = { ...input, platform, image_type: type, image_position: pos, sku_image: 'https://example.org/sku' };
      const prepared = prepareGeneration(body);
      const expected = legacy({ first: () => ({ json: { body } }) });
      assert.equal(prepared.finalPrompt, expected.finalPrompt, name);
      assert.deepEqual(prepared.imagesArray, expected.imagesArray, name);
      assert.deepEqual(prepared.promptVersion, { system: 0, position: 0 });
    }
  }
});

test('独立选择系统和位置版本，兼容数组及 JSON，SKU 自定义描述优先', () => {
  const rows = { system: { version: 9, content: '系统' }, sub_3: { version: 4, content: '位置' } };
  assert.deepEqual(promptKeys(input), ['system', 'sub_3']);
  const prepared = prepareGeneration({ ...input, auxiliary_images: ['https://example.org/extra'] }, rows);
  assert.equal(prepared.finalPrompt.trim(), '系统\n位置');
  assert.deepEqual(prepared.imagesArray, [input.reference_image, 'https://example.org/extra']);
  assert.deepEqual(prepared.promptVersion, { system: 9, position: 4 });
  const partial = prepareGeneration({ ...input, auxiliary_images: 'oops' }, { system: rows.system });
  assert.ok(partial.finalPrompt.includes(DEFAULT_PROMPTS.sub_3));
  assert.deepEqual(partial.imagesArray, [input.reference_image]);
  assert.deepEqual(partial.promptVersion, { system: 9, position: 0 });
  const sku = prepareGeneration({ ...input, image_type: 'sku', sku_image: 'https://example.org/sku', sku_description: '自定义' });
  assert.deepEqual(sku.imagesArray, ['https://example.org/sku']);
  assert.equal(sku.finalPrompt, '自定义');
});

test('主备请求按渠道传递分组模型、全部参考图并安全编码查询 ID', () => {
  const prepared = prepareGeneration(input);
  const primary = buildSubmitRequest('lk888', prepared, 'primary-example');
  const backup = buildSubmitRequest('grsai', prepared, 'backup-example');
  assert.equal(primary.url, 'https://api.lk888.ai/v1/media/generate');
  assert.equal(primary.init.headers.Authorization, 'Bearer primary-example');
  assert.deepEqual(JSON.parse(primary.init.body), {
    model: 'tt-image-2', prompt: prepared.finalPrompt,
    params: { background: 'auto', complexity: 'medium', output_format: 'png', quality: 'auto',
      size: '1024x1024', version: 'flare', images: prepared.imagesArray },
  });
  const legacy = JSON.parse(buildSubmitRequest('lk888', prepared, 'test', 'gpt-image-2').init.body);
  assert.equal(legacy.params.aspect_ratio, '1:1');
  assert.equal(legacy.params.resolution, '1K');
  assert.equal(backup.url, 'https://grsai.dakka.com.cn/v1/api/generate');
  assert.equal(JSON.parse(backup.init.body).model, 'gpt-image-2');
  assert.equal(JSON.parse(backup.init.body).replyType, 'async');
  assert.equal(buildPollRequest('grsai', 'x&y', 'example').url, 'https://grsai.dakka.com.cn/v1/api/result?id=x%26y');
  assert.equal(buildPollRequest('lk888', 'x&y', 'example').url, 'https://api.lk888.ai/v1/media/status?task_id=x%26y');
  assert.throws(() => buildSubmitRequest('grsai', prepared, { GRSAI_KEY: 'global' }), /密钥/);
  assert.throws(() => buildPollRequest('lk888', 1, ''), /密钥/);
});

test('GRSAI 识别包装任务、业务失败和无 URL 的成功响应', () => {
  for (const body of [{ id: 42 }, { task_id: '42' }, { body: { data: { id: 42 } } }]) {
    assert.deepEqual(parseSubmission('grsai', body), { status: 'pending', taskId: '42' });
  }
  assert.equal(parseSubmission('grsai', {}).status, 'failed');
  assert.equal(parsePoll('grsai', { status: 'running' }).status, 'pending');
  assert.deepEqual(parsePoll('grsai', { status: 'SUCCEEDED', results: [{ url: output }] }), { status: 'succeeded', imageUrl: output });
  assert.equal(parsePoll('grsai', { status: 'succeeded' }).status, 'failed');
  assert.equal(parsePoll('grsai', { status: 'violation' }).retryable, true);
  assert.equal(parsePoll('grsai', { statusCode: 403 }).retryable, false);
});

test('LK888 支持多种任务 ID 和同步返回，轮询必须明确终态且仅使用 state 与 result_url', () => {
  for (const data of [{ task_ids: [42] }, { 任务ids: [42] }, { task_id: 42 }]) {
    assert.deepEqual(parseSubmission('lk888', { code: 200, data }), { status: 'pending', taskId: '42' });
  }
  assert.equal(parseSubmission('lk888', { data: [{ url: output }] }).imageUrl, output);
  for (const body of [{ state: 'success', result_url: output }, { state: 'failed', is_final: false },
    { state: 'success', is_final: 'true' }, { status: '已完成', is_final: true, result_url: output }]) {
    assert.equal(parsePoll('lk888', body).status, 'pending');
  }
  assert.equal(parsePoll('lk888', { result: { state: 'success', is_final: true, status: '失败', result_url: output } }).imageUrl, output);
  for (const body of [{ state: 'failed', is_final: true, status: '已完成' }, { state: 'success', is_final: true, url: output }]) {
    assert.equal(parsePoll('lk888', body).status, 'failed');
  }
});

test('图片回调携带计划和版本，失败回调保留 retryable', () => {
  const prepared = prepareGeneration(input);
  assert.deepEqual(buildCallback(input, prepared, { status: 'succeeded', imageUrl: output }), {
    ...ids, ...fields, image_url: output, prompt_version: prepared.promptVersion,
  });
  assert.deepEqual(buildCallback(input, prepared, { status: 'failed', error: '拒绝', retryable: false }), {
    ...ids, ...fields, error: '拒绝', retryable: false,
  });
});

test('Shopee 标题请求和回调包含完整规格，拒绝重复组合和非法 JSON', () => {
  const prepared = prepareGeneration(metadata);
  const req = buildSubmitRequest('metadata', prepared, 'example');
  assert.equal(req.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(req.init.body.includes(ids.callback_secret), false);
  assert.equal(JSON.parse(req.init.body).messages[1].content[1].image_url.url, input.reference_image);
  const products = [{ sub_task_id: 's', product_name: 'Hộp đựng đồ', product_description: 'a'.repeat(100) }];
  const variation_labels = { name1: 'Màu', name2: 'Size', values: [
    { id: 'a', option1: 'Trắng', option2: 'L' }, { id: 'b', option1: 'Trắng', option2: 'S' },
  ] };
  const result = parseSubmission('metadata', completion({ products, variation_labels }), prepared);
  assert.deepEqual(buildCallback(metadata, prepared, result), { ...ids, workflow_type: 'title', products, variation_labels });
  variation_labels.values[1].option2 = 'L';
  assert.equal(parseSubmission('metadata', completion({ products, variation_labels }), prepared).status, 'failed');
  assert.equal(parseSubmission('metadata', { choices: [{ message: { content: '{' } }] }, prepared).status, 'failed');
  assert.throws(() => prepareGeneration({ ...metadata, sub_task_count: 2 }), /sub_task_count/);
});

test('聚水潭元数据按 SKU 原顺序回调，拒绝错配的 SKU', () => {
  const payload = { ...metadata, platform: 'jst', workflow_type: 'metadata', products: metadata.sub_tasks };
  const prepared = prepareGeneration(payload);
  const products = [{ sub_task_id: 's', product_title: '整理箱', product_description: '家用', recommended_copy: '收纳',
    sku_titles: [{ variant_id: 'b', title: '白小' }, { variant_id: 'a', title: '白大' }] }];
  const result = parseSubmission('metadata', completion({ products }), prepared);
  const callback = buildCallback(payload, prepared, result);
  assert.equal(callback.workflow_type, 'metadata');
  assert.equal(callback.plan_id, 'plan');
  assert.equal(callback.products[0].sku_titles[0].variant_id, 'a');
  products[0].sku_titles[0].variant_id = 'c';
  assert.equal(parseSubmission('title', completion({ products }), prepared).status, 'failed');
});
