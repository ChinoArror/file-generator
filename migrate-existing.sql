DROP TABLE IF EXISTS generated_files_next;

CREATE TABLE generated_files_next (
  uuid TEXT PRIMARY KEY,
  user_uuid TEXT,
  prompt_source TEXT NOT NULL,
  file_type TEXT NOT NULL,
  file_name TEXT NOT NULL,
  summary_text TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  request_mode TEXT NOT NULL DEFAULT 'sync',
  request_options TEXT,
  generated_text TEXT,
  r2_key TEXT,
  error_message TEXT,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO generated_files_next (
  uuid,
  user_uuid,
  prompt_source,
  file_type,
  file_name,
  summary_text,
  status,
  request_mode,
  request_options,
  generated_text,
  r2_key,
  error_message,
  total_tokens,
  created_at,
  updated_at
)
SELECT
  uuid,
  NULL,
  prompt_source,
  file_type,
  uuid || '.' || file_type,
  substr(replace(replace(prompt_source, char(10), ' '), char(13), ' '), 1, 12),
  'ready',
  'sync',
  json_object('withoutAgent', 0, 'keepMarkdown', 0, 'pageSize', CASE WHEN file_type IN ('pdf', 'docx') THEN 'a4' ELSE 'none' END, 'pageCount', CASE WHEN file_type IN ('pdf', 'docx') THEN 1 ELSE 0 END, 'async', 0),
  NULL,
  r2_key,
  NULL,
  0,
  created_at,
  created_at
FROM generated_files;

DROP TABLE generated_files;
ALTER TABLE generated_files_next RENAME TO generated_files;

CREATE INDEX IF NOT EXISTS idx_generated_files_status
  ON generated_files(status);

CREATE INDEX IF NOT EXISTS idx_generated_files_created_at
ON generated_files(created_at);

CREATE INDEX IF NOT EXISTS idx_generated_files_user_uuid
ON generated_files(user_uuid);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  key_prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_api_keys_status
  ON api_keys(status);

CREATE INDEX IF NOT EXISTS idx_api_keys_created_at
  ON api_keys(created_at);
