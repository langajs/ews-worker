import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_ORIGINAL_IMAGE_BYTES, archiveOriginalImage, detectOriginalImageType,
  imageObjectKey, validateArchivedImageObject,
} from '../src/image-archive.js';

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50]);
const locator = { task_id: 'task/a', sub_task_id: 'sub b', image_type: 'sub', image_position: 2, plan_id: 'plan\\1' };

test('detects original image types by file signature and creates type-specific safe R2 keys', () => {
  assert.equal(detectOriginalImageType(png, 'application/octet-stream'), 'image/png');
  assert.equal(detectOriginalImageType(jpeg, 'application/octet-stream'), 'image/jpeg');
  assert.equal(detectOriginalImageType(webp, 'application/octet-stream'), 'image/webp');
  assert.equal(detectOriginalImageType(new TextEncoder().encode('<html>not an image</html>'), 'image/jpeg'), '');
  assert.equal(imageObjectKey('task/a', 'sub b', 'sub', 2, 'plan\\1', 'image/png'), 'ews/task_a/sub_b/sub_2_plan_1.png');
  assert.equal(imageObjectKey('task', 'sub', 'sub', 2, 'plan', 'image/webp'), 'ews/task/sub/sub_2_plan.webp');
});

test('archives original model bytes in R2 with matching MIME, extension and digest metadata', async () => {
  const stored = new Map();
  const env = { R2: { async put(key, bytes, options) { stored.set(key, { bytes, ...options }); } } };
  const fetchImpl = async () => new Response(png, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
  const archived = await archiveOriginalImage(env, 'https://output.example/image', locator, fetchImpl);

  assert.equal(archived.r2_key, 'ews/task_a/sub_b/sub_2_plan_1.png');
  assert.equal(archived.content_type, 'image/png');
  assert.equal(archived.size_bytes, png.byteLength);
  assert.match(archived.sha256, /^[a-f0-9]{64}$/);
  const object = stored.get(archived.r2_key);
  assert.deepEqual(new Uint8Array(object.bytes), png);
  assert.equal(object.httpMetadata.contentType, 'image/png');
  assert.equal(object.customMetadata.sha256, archived.sha256);
  assert.equal(object.customMetadata['plan-id'], locator.plan_id);
});

test('rejects empty, oversized, failed and non-image model responses without writing R2', async () => {
  let writes = 0;
  const env = { R2: { async put() { writes++; } } };
  const cases = [
    [() => new Response(png, { headers: { 'content-length': String(MAX_ORIGINAL_IMAGE_BYTES + 1) } }), /超过 16MB/],
    [() => new Response(new Uint8Array()), /空图片/],
    [() => new Response('<html>expired</html>', { headers: { 'content-type': 'text/html' } }), /不支持的模型图片类型/],
    [() => new Response(null, { status: 502 }), /HTTP 502/],
  ];
  for (const [fetchImpl, pattern] of cases) {
    await assert.rejects(archiveOriginalImage(env, 'https://output.example/image', locator, fetchImpl), pattern);
  }
  assert.equal(writes, 0);
});

test('callback validation binds type, extension, size, plan and digest to the stored original', async () => {
  const metadata = { 'plan-id': locator.plan_id, sha256: 'a'.repeat(64) };
  const object = { size: png.byteLength, httpMetadata: { contentType: 'image/png' }, customMetadata: metadata };
  const key = 'ews/task_a/sub_b/sub_2_plan_1.png';
  assert.equal(validateArchivedImageObject(locator, key, 'a'.repeat(64), object).valid, true);
  assert.equal(validateArchivedImageObject(locator, key.replace('.png', '.jpg'), 'a'.repeat(64), object).valid, false);
  assert.equal(validateArchivedImageObject(locator, key, 'b'.repeat(64), object).valid, false);
  assert.equal(validateArchivedImageObject(locator, key, 'a'.repeat(64), { ...object, size: MAX_ORIGINAL_IMAGE_BYTES + 1 }).valid, false);
  assert.equal(validateArchivedImageObject(locator, key, 'a'.repeat(64), {
    ...object, customMetadata: { ...metadata, 'plan-id': 'other' },
  }).valid, false);
});
