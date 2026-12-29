-- 两个平台共用。已有提示词不覆盖，种子数据见 0020_seed_workflow_prompts.sql。
CREATE TABLE IF NOT EXISTS prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  prompt_key TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  content TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER DEFAULT (unixepoch()),
  UNIQUE (prompt_key, version)
);
CREATE INDEX IF NOT EXISTS idx_prompts_active ON prompts (prompt_key, is_active);

CREATE TABLE IF NOT EXISTS image_jobs (
  plan_id TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  provider TEXT NOT NULL,
  grsai_task_id TEXT,
  status TEXT NOT NULL,
  result_json TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plan_id, attempt, provider)
);

-- 与任务保留期一致，包括用户删除任务和重新生成整套计划。
CREATE TRIGGER IF NOT EXISTS ews_jst_drop_image_jobs AFTER DELETE ON ews_jst_push_plans
BEGIN
  DELETE FROM image_jobs WHERE plan_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS ews_shopee_drop_image_jobs AFTER DELETE ON ews_shopee_push_plans
BEGIN
  DELETE FROM image_jobs WHERE plan_id=OLD.id;
END;
