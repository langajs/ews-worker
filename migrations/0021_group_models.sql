-- Shopee 分组的主渠道和模型凭据。密文包含独立随机 IV 和认证标签，未配置为 NULL。
CREATE TABLE IF NOT EXISTS ews_group_models (
  group_id TEXT NOT NULL PRIMARY KEY REFERENCES ews_groups(id) ON DELETE CASCADE,
  primary_provider TEXT NOT NULL DEFAULT 'lk888' CHECK (primary_provider IN ('lk888', 'grsai')),
  lk888_ciphertext TEXT,
  grsai_ciphertext TEXT,
  metadata_ciphertext TEXT,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- prompts 保留为只读默认值。首次编辑某个键时保存该组默认版本，再创建新版本。
CREATE TABLE IF NOT EXISTS ews_group_prompts (
  group_id TEXT NOT NULL REFERENCES ews_groups(id) ON DELETE CASCADE,
  prompt_key TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  content TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (group_id, prompt_key, version)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_ews_group_prompts_active
  ON ews_group_prompts (group_id, prompt_key) WHERE is_active = 1;
