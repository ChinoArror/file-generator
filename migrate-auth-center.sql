ALTER TABLE generated_files ADD COLUMN user_uuid TEXT;
ALTER TABLE generated_files ADD COLUMN total_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE api_keys ADD COLUMN created_by_uuid TEXT;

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
