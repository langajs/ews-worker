const clean = value => String(value || '').trim();
const json = value => JSON.stringify(value, null, 2);

function indexed(items, field, expected, label) {
  if (!Array.isArray(items) || items.length !== expected) throw new Error(`${label} 数量不匹配`);
  const map = new Map(items.map(item => [clean(item?.[field]), item]));
  if (map.has('') || map.size !== expected) throw new Error(`${label} 的 ${field} 缺失或重复`);
  return map;
}

function bounded(value, min, max, label) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (text.length < min || text.length > max) throw new Error(`${label} 长度必须为 ${min}~${max} 字符`);
  return text;
}

// 只允许已知输入字段进入模型上下文，尤其不要把任务回调地址和凭证传给模型。
export function prepareMetadata(payload, rules) {
  const jst = payload.platform === 'jst' || payload.workflow_type === 'metadata';
  const productType = ['single', 'one', 'two'].includes(payload.product_type) ? payload.product_type : 'one';
  const sourceBrief = bounded(clean(payload.source_brief), 10, 2000, 'source_brief');
  const referenceTitle = clean(payload.reference_title) || '无';
  const source = jst ? payload.products : payload.sub_tasks;
  if (!Array.isArray(source) || !source.length || (jst && source.length > 10)) throw new Error('商品批次无效');
  if (!jst && Number(payload.sub_task_count) !== source.length) throw new Error('sub_task_count 与 sub_tasks 数量不一致');
  const products = source.map(item => ({ sub_task_id: clean(item?.sub_task_id), set_index: Number(item?.set_index) || 0 }));
  indexed(products, 'sub_task_id', products.length, '商品');
  const variants = productType === 'single' || !Array.isArray(payload.variants) ? [] : payload.variants.map(item => ({
    id: clean(item?.id), option1: clean(item?.option1), option2: clean(item?.option2),
    ...(jst && {
      tier1_name: clean(item?.tier1_name), tier2_name: clean(item?.tier2_name), sku_description: clean(item?.sku_description),
    }),
  }));
  indexed(variants, 'id', variants.length, '规格');
  if (variants.some(v => !v.option1)) throw new Error('variants 包含无效记录');
  if (jst && products.length * variants.length > 100) throw new Error('单批 SKU 标题数量不能超过 100');
  const variation_name1 = clean(payload.variation_name1);
  const variation_name2 = clean(payload.variation_name2);
  if (!jst && productType !== 'single' && (!variation_name1 || !variants.length)) throw new Error('缺少一级规格信息');
  if (!jst && productType === 'two' && (!variation_name2 || variants.some(v => !v.option2))) throw new Error('二维规格信息不完整');

  const shape = jst ? {
    products: products.map(({ sub_task_id }) => ({
      sub_task_id, product_title: '商品标题', recommended_copy: '推荐文案', product_description: '商品描述',
      sku_titles: variants.map(v => ({ variant_id: v.id, title: 'SKU标题' })),
    })),
  } : {
    products: products.map(({ sub_task_id }) => ({
      sub_task_id, product_name: '越南语商品标题', product_description: '越南语商品描述',
    })),
    variation_labels: productType === 'single' ? { name1: '', name2: '', values: [] } : {
      name1: '越南语一级规格名', name2: productType === 'two' ? '越南语二级规格名' : '',
      values: variants.map(({ id }) => ({ id, option1: '越南语一级规格值', option2: productType === 'two' ? '越南语二级规格值' : '' })),
    },
  };
  const finalPrompt = [
    jst ? '你是国内电商商品信息编辑。根据确定的商品事实，一次生成聚水潭模板需要的商品标题、推荐文案、商品描述和SKU标题。'
      : '你是 Shopee 越南站商品信息编辑。根据用户确认的商品事实，生成可直接写入官方批量上传模板的商品元数据。',
    `商品事实：\n${sourceBrief}`,
    `可选参考标题：\n${referenceTitle}`,
    jst ? `本批商品：\n${json(products)}\n\n规格组合：\n${json(variants)}`
      : `商品规格结构：\n${json({ product_type: productType, variation_name1, variation_name2, variants })}`,
    `${jst ? '严格输出结构' : '输出对象结构'}：\n${json(shape)}`,
    `${jst ? '要求' : '必须遵守'}：\n${rules}`,
  ].join('\n\n');
  const imagesArray = Array.isArray(payload.reference_images) ? payload.reference_images.map(clean).filter(Boolean) : [];
  return { jst, productType, products, variants, finalPrompt, imagesArray };
}

function shopeeLabels(labels, { productType, variants }) {
  if (productType === 'single') return { name1: '', name2: '', values: [] };
  const two = productType === 'two';
  const name1 = bounded(labels?.name1, 1, 14, '一级规格名');
  const name2 = two ? bounded(labels?.name2, 1, 14, '二级规格名') : '';
  const byId = indexed(labels?.values, 'id', variants.length, '规格翻译');
  const translations = new Map();
  const combinations = new Set();
  const values = variants.map(source => {
    const row = byId.get(source.id);
    if (!row) throw new Error('缺少规格 ID');
    const option1 = bounded(row.option1, 1, 20, '一级规格值');
    const option2 = two ? bounded(row.option2, 1, 20, '二级规格值') : '';
    const key = source.option1.toLocaleLowerCase('vi');
    const translated = option1.toLocaleLowerCase('vi');
    if (translations.has(key) && translations.get(key) !== translated) throw new Error('一级规格翻译不一致');
    translations.set(key, translated);
    const pair = JSON.stringify([translated, option2.toLocaleLowerCase('vi')]);
    if (combinations.has(pair)) throw new Error('规格翻译产生重复组合');
    combinations.add(pair);
    return { id: source.id, option1, option2 };
  });
  return { name1, name2, values };
}

export function parseMetadata(body, prepared) {
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new Error('模型未返回商品元数据');
  let parsed;
  try { parsed = JSON.parse(content.replace(/^\s*```(?:json)?\s*|\s*```\s*$/gi, '')); }
  catch { throw new Error('商品元数据不是合法 JSON 对象'); }
  const byId = indexed(parsed?.products, 'sub_task_id', prepared.products.length, '商品');
  const products = prepared.products.map(({ sub_task_id }) => {
    const row = byId.get(sub_task_id);
    if (!row) throw new Error('缺少 sub_task_id');
    if (!prepared.jst) return {
      sub_task_id,
      product_name: bounded(row.product_name, 10, 120, '商品标题'),
      product_description: bounded(row.product_description, 100, 3000, '商品描述'),
    };
    const skus = indexed(row.sku_titles, 'variant_id', prepared.variants.length, 'SKU 标题');
    return {
      sub_task_id,
      product_title: bounded(row.product_title, 1, 200, '商品标题'),
      recommended_copy: bounded(row.recommended_copy, 1, 1000, '推荐文案'),
      product_description: bounded(row.product_description, 1, 3000, '商品描述'),
      sku_titles: prepared.variants.map(({ id }) => ({
        variant_id: id, title: bounded(skus.get(id)?.title, 1, 30, 'SKU 标题'),
      })),
    };
  });
  if (prepared.jst) return { products };
  if (new Set(products.map(item => item.product_name.toLocaleLowerCase('vi'))).size !== products.length) {
    throw new Error('商品标题存在重复项');
  }
  return { products, variation_labels: shopeeLabels(parsed.variation_labels, prepared) };
}
