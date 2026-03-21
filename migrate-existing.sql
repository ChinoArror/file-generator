DROP TABLE IF EXISTS generated_files_next;

CREATE TABLE generated_files_next (
  uuid TEXT PRIMARY KEY,
  prompt_source TEXT NOT NULL,
  file_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  request_mode TEXT NOT NULL DEFAULT 'sync',
  generated_text TEXT,
  r2_key TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO generated_files_next (
  uuid,
  prompt_source,
  file_type,
  status,
  request_mode,
  generated_text,
  r2_key,
  error_message,
  created_at,
  updated_at
)
SELECT
  uuid,
  prompt_source,
  file_type,
  'ready',
  'sync',
  NULL,
  r2_key,
  NULL,
  created_at,
  created_at
FROM generated_files;

DROP TABLE generated_files;
ALTER TABLE generated_files_next RENAME TO generated_files;

CREATE INDEX IF NOT EXISTS idx_generated_files_status
  ON generated_files(status);

CREATE INDEX IF NOT EXISTS idx_generated_files_created_at
  ON generated_files(created_at);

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
