ALTER TABLE generated_files ADD COLUMN summary_text TEXT;

UPDATE generated_files
SET summary_text = substr(replace(replace(prompt_source, char(10), ' '), char(13), ' '), 1, 12)
WHERE summary_text IS NULL OR summary_text = '';
