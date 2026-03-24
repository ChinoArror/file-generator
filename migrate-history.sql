ALTER TABLE generated_files ADD COLUMN file_name TEXT;
ALTER TABLE generated_files ADD COLUMN request_options TEXT;

UPDATE generated_files
SET file_name = uuid || '.' || file_type
WHERE file_name IS NULL OR file_name = '';

UPDATE generated_files
SET request_options = json_object(
  'withoutAgent', 0,
  'keepMarkdown', 0,
  'pageSize', CASE WHEN file_type IN ('pdf', 'docx') THEN 'a4' ELSE 'none' END,
  'pageCount', CASE WHEN file_type IN ('pdf', 'docx') THEN 1 ELSE 0 END,
  'async', CASE WHEN request_mode = 'async' THEN 1 ELSE 0 END
)
WHERE request_options IS NULL;

CREATE INDEX IF NOT EXISTS idx_generated_files_user_uuid
  ON generated_files(user_uuid);
