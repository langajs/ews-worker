# n8n 历史工作流回归资料

线上 Shopee 图片与商品元数据编排已经迁移到 Cloudflare Workflows。Worker 直接创建 Workflow 实例，不再部署 n8n 外部节点，生产链路也不再调用 n8n、独立图片 sidecar、BullMQ 或 Valkey。

本目录只保留历史 `*.json` 工作流，用于内置提示词、参考图提取和渠道响应解析的回归对照。系统配置表中的 `n8n_title_enabled`、`n8n_sku_image_enabled` 和 `n8n_*_webhook` 是兼容旧 D1 数据的字段名，当前由 Worker 和 Cloudflare Workflows 解释。

模型返回的 JPEG、PNG 或 WebP 原图由 Workflow 直接归档到 R2，保留原始字节和 MIME。用户在任务列表执行“打包图片”时，由浏览器把非 JPEG 原图转换为 quality 88 的 JPEG 后写入 ZIP。
