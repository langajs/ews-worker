-- 初始提示词与 image-workflow/defaults.js 一致。保留已配置的版本及其启用状态。
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'system', 1, '
你是一个专业电商产品视觉设计师。

目标市场：越南。

产品视觉要求：

1. 产品必须保持100%一致：
- 产品外观不可改变
- 产品颜色不可改变
- 产品包装不可改变
- 包装上的文字不可修改
- 产品结构不可变形

2. 图片风格：
- 商业电商摄影风格
- 空间立体感
- 广角视觉效果
- 真实高清质感

3. 文字要求：
- 所有卖点文字、营销文案必须使用越南语
- 越南语必须自然真实
- 不出现中文
- 不出现英文营销词

4. 排版要求：
- 避免文字遮挡产品主体
- 不生成白色留白区域

5. 营销限制：
- 不出现具体价格数字
- 可以表达优惠、赠品、限时活动
- 不虚构产品不存在的功能

当前附图设计方向：

', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'system');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'sub_2', 1, '
产品场景展示图。
将产品放置在真实生活使用环境中，
突出消费者实际使用场景。
场景符合越南家庭生活习惯，
增强用户代入感和购买欲。
采用商业摄影效果，
保持产品主体真实一致。
', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'sub_2');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'sub_3', 1, '
产品功能展示图。
重点展示产品核心功能和使用方式。
通过视觉表达产品如何解决用户问题。
突出产品价值，
保持产品结构、包装、颜色完全一致。
', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'sub_3');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'sub_4', 1, '
产品卖点展示图。
围绕产品核心优势制作电商宣传视觉。
突出主要卖点，
使用简洁真实的越南语营销文字。
不要夸大效果，
保持产品真实性。
', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'sub_4');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'sub_5', 1, '
产品细节展示图。
展示产品材质、结构、工艺细节。
采用商业微距摄影效果，
提升用户对产品品质的信任。
禁止修改产品细节。
', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'sub_5');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'sub_6', 1, '
产品使用步骤展示图。
展示用户正确使用流程。
通过连续视觉步骤表达操作方式。
画面清晰易懂，
符合越南消费者观看习惯。
', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'sub_6');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'sub_7', 1, '
产品效果对比展示图。
展示使用前后的视觉区别。
突出产品带来的改善效果。
不要生成虚假夸张效果，
保持真实可信。
', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'sub_7');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'sub_8', 1, '
产品生活方式种草图。
模拟越南用户真实生活场景。
展示产品融入日常生活后的便利。
画面具有社交媒体种草感。
', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'sub_8');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'sub_9', 1, '
产品营销转化图。
设计高点击率电商附图。
突出购买理由、优惠信息、赠品信息。
适合 TikTok Shop 越南市场。
增强消费者购买决策。
', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'sub_9');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'main', 1, '你是一个视觉产品设计，产品视觉效果：空间立体 视觉广角从下网上的广角 3D建模效果,目标市场:越南,所有的卖点词、文字、营销文案等全部使用越南语（要真实,严格保持产品一致性,不要出现变形,风格可以偏海报一点，突出半价优惠,注意不要出现价格,标注前一百名有额外赠品），产品的**包装**、**包装上的文字**、**图片**、**细节**等，不可以做任何修改。', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'main');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'sku', 1, '基于当前 SKU 参考图生成一张 1:1 电商规格图，主体清晰完整。
严格保持参考图中的产品品类、数量、结构、包装、商标、文字、颜色、材质和配件一致。
使用干净、明亮、真实的商业摄影背景，主体居中，不裁切商品。
不得擅自增减商品数量，不得新增促销文案、价格、水印、边框、拼图或无关配件。', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'sku');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'metadata', 1, '1. 只输出一个严格 JSON 对象，不要 Markdown、代码围栏、注释或解释。
2. products 必须严格对应输入的全部 sub_task_id，不得增删或改写 ID。
3. product_name 使用自然越南语，按“主关键词 + 副关键词 + 长尾词 + 属性词”的语义顺序组织，长度60~110字符，硬限制10~120字符；同批标题不得重复。
4. product_description 使用自然越南语，长度建议300~800字符，硬限制100~3000字符。描述产品类型、已知材质、功能、规格、适用场景、包装或使用注意事项，只能使用商品事实中明确的信息。
5. 禁止虚构品牌、材质、认证、产地、赠品、保修、疗效、销量、价格或夸大承诺；不要写店铺名、联系方式、外链或标签词堆砌。
6. variation_labels 只做规格标签规范化或越南语翻译，不改变含义、不合并组合、不生成营销文案。
7. 规格名长度1~14字符，规格值长度1~20字符。相同原始 option1 在不同组合中必须返回完全相同的 option1。
8. product_type=single 时 variation_labels 必须保持空名称和空 values；product_type=one 时 name2 和每个 option2 必须为空；product_type=two 时两级名称和值都必须填写。
9. variation_labels.values 必须严格保留输入 variants 的 id 和数量。', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'metadata');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'jst_main', 1, '生成一张国内电商商品主图。
主体居中完整，构图有视觉重点，适合作为国内电商首图。
必须严格保持商品品类、结构、包装、商标、材质和已有文字一致，不虚构功能。
画面清晰真实，不生成价格、水印、边框或无关商品。', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'jst_main');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'jst_sub', 1, '生成一张国内电商商品附图。
根据图片位置变化角度、细节或使用场景，不重复主图构图。
必须严格保持商品品类、结构、包装、商标、材质和已有文字一致，不虚构功能。
画面清晰真实，不生成价格、水印、边框或无关商品。', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'jst_sub');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'jst_detail', 1, '生成一张国内电商商品详情图。
使用3:4竖版构图，清楚展示材质、结构、细节或使用场景。
必须严格保持商品品类、结构、包装、商标、材质和已有文字一致，不虚构功能。
画面清晰真实，不生成价格、水印、边框或无关商品。', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'jst_detail');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'jst_sku', 1, '基于当前 SKU 参考图生成一张 1:1 电商规格图，主体清晰完整。
严格保持参考图中的产品品类、数量、结构、包装、商标、文字、颜色、材质和配件一致。
使用干净、明亮、真实的商业摄影背景，主体居中，不裁切商品。
不得擅自增减商品数量，不得新增促销文案、价格、水印、边框、拼图或无关配件。', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'jst_sku');
INSERT OR IGNORE INTO prompts (prompt_key, version, content, is_active)
SELECT 'jst_metadata', 1, '1. 只输出一个严格JSON对象，不要Markdown、代码围栏、注释或解释。
2. products必须严格保留输入的sub_task_id和数量，不得增删、改写或重复。
3. 每套商品生成有差异但事实一致的product_title，长度1~200字符，符合国内电商搜索习惯，不堆砌无关词。
4. recommended_copy长度1~1000字符，product_description长度1~3000字符，只使用商品事实中明确的信息。
5. 禁止虚构品牌、材质、认证、产地、赠品、保修、疗效、销量、价格或夸大承诺。
6. 每套sku_titles必须严格保留全部variant_id及数量；title长度1~30字符，清楚包含对应完整规格值，可追加简短事实卖点。
7. 同一一级规格在二维组合中含义必须一致，不得合并、拆分或改写规格组合。
8. variants为空时，每套sku_titles必须返回空数组。', 1
WHERE NOT EXISTS (SELECT 1 FROM prompts WHERE prompt_key = 'jst_metadata');
