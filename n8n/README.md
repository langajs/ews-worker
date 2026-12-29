# n8n 历史资料与图片 sidecar

线上 Shopee 图片和商品元数据编排已于 2026-12-29 迁移到 Cloudflare Workflows。Worker 直接创建 Workflow 实例，不再部署 n8n 外部节点；管理员界面的“部署 Wiki”、安装脚本和下载接口均已移除。

本目录仅保留两类内容：

- `*.json` 是迁移前的历史工作流，用于内置提示词、参考图提取和渠道响应解析的回归对照，不再作为生产部署入口。系统配置表中的 `n8n_title_enabled`、`n8n_sku_image_enabled` 和 `n8n_*_webhook` 是兼容旧 D1 数据的字段名，当前由 Worker 和 Cloudflare Workflows 解释。
- `image-sidecar/` 是独立图片处理服务，继续承接 Workflow 输出的图片任务，完成 Fastify 鉴权、BullMQ/Valkey 排队、Sharp 转码、R2 直传和 Worker 回调。部署及接口说明见 [`image-sidecar/README.md`](image-sidecar/README.md)。

聚水潭平台暂时停用，历史任务和导出数据保留。当前生产调用链为：

```text
Worker -> Cloudflare Workflow -> 模型供应商
       <- /api/callback <- Sidecar <- R2 / D1
```
