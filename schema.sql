CREATE TABLE IF NOT EXISTS generated_files (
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
  created_by_uuid TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_api_keys_status
  ON api_keys(status);

CREATE INDEX IF NOT EXISTS idx_api_keys_created_at
  ON api_keys(created_at);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uuid TEXT NOT NULL UNIQUE,
  user_id INTEGER,
  name TEXT,
  username TEXT,
  token TEXT,
  timestamp INTEGER,
  token_issued_at INTEGER,
  token_expires_at INTEGER,
  is_admin INTEGER NOT NULL DEFAULT 0,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_uuid
  ON users(uuid);

CREATE INDEX IF NOT EXISTS idx_users_username
  ON users(username);
