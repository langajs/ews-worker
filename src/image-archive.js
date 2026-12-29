export const MAX_ORIGINAL_IMAGE_BYTES = 16 * 1024 * 1024;

const MIME_EXTENSIONS = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
});

export function detectOriginalImageType(value, declaredType = '') {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return '';
}

export function originalImageExtension(contentType) {
  const extension = MIME_EXTENSIONS[String(contentType || '').toLowerCase()];
  if (!extension) throw new Error(`不支持的模型图片类型: ${contentType || 'unknown'}`);
  return extension;
}

export function imageObjectKey(taskId, subTaskId, imageType, imagePosition, planId, contentType = 'image/jpeg') {
  const safe = value => String(value || '').replace(/[^A-Za-z0-9_-]/g, '_');
  return `ews/${safe(taskId)}/${safe(subTaskId)}/${safe(imageType)}_${parseInt(imagePosition)}_${safe(planId)}.${originalImageExtension(contentType)}`;
}

export function sha256Hex(value) {
  return crypto.subtle.digest('SHA-256', value).then(digest =>
    [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join(''));
}

export async function archiveOriginalImage(env, sourceUrl, locator, fetchImpl = fetch) {
  if (!/^https?:\/\//i.test(String(sourceUrl || ''))) throw new Error('模型图片地址无效');
  const response = await fetchImpl(sourceUrl, { redirect: 'follow', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`模型图片下载失败: HTTP ${response.status}`);
  const declaredSize = Number(response.headers.get('content-length') || 0);
  if (declaredSize > MAX_ORIGINAL_IMAGE_BYTES) throw new Error('模型原始图片超过 16MB');
  const bytes = await response.arrayBuffer();
  if (!bytes.byteLength) throw new Error('模型返回了空图片');
  if (bytes.byteLength > MAX_ORIGINAL_IMAGE_BYTES) throw new Error('模型原始图片超过 16MB');
  const contentType = detectOriginalImageType(bytes, response.headers.get('content-type') || '');
  const extension = originalImageExtension(contentType);
  const r2Key = imageObjectKey(locator.task_id, locator.sub_task_id, locator.image_type,
    locator.image_position, locator.plan_id, contentType);
  const sha256 = await sha256Hex(bytes);
  await env.R2.put(r2Key, bytes, {
    httpMetadata: { contentType },
    customMetadata: { 'plan-id': String(locator.plan_id), sha256 },
  });
  return { r2_key: r2Key, sha256, size_bytes: bytes.byteLength, content_type: contentType, extension };
}

export function validateArchivedImageObject(locator, r2Key, sha256, object) {
  const supportedTypes = Object.keys(MIME_EXTENSIONS);
  const expectedKeys = supportedTypes.map(type => imageObjectKey(locator.task_id, locator.sub_task_id,
    locator.image_type, locator.image_position, locator.plan_id, type));
  const contentType = String(object?.httpMetadata?.contentType || '').split(';', 1)[0].trim().toLowerCase();
  const expectedKey = supportedTypes.includes(contentType)
    ? imageObjectKey(locator.task_id, locator.sub_task_id, locator.image_type, locator.image_position,
      locator.plan_id, contentType) : '';
  const storedSha256 = String(object?.customMetadata?.sha256 || '').toLowerCase();
  const storedPlanId = String(object?.customMetadata?.['plan-id'] || '');
  const valid = expectedKeys.includes(r2Key)
    && Number.isFinite(object?.size) && object.size >= 1 && object.size <= MAX_ORIGINAL_IMAGE_BYTES
    && Boolean(expectedKey) && r2Key === expectedKey
    && /^[a-f0-9]{64}$/.test(sha256)
    && storedSha256 === sha256
    && storedPlanId === String(locator.plan_id);
  return { valid, contentType };
}
