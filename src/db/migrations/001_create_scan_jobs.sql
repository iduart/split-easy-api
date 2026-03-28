-- Up Migration: Create scan_jobs table

CREATE TABLE scan_jobs (
  id            TEXT        PRIMARY KEY,
  user_id       UUID        NOT NULL,
  status        TEXT        NOT NULL DEFAULT 'pending_upload'
                            CHECK (status IN (
                              'pending_upload', 'uploaded', 'processing',
                              'normalizing', 'completed', 'failed', 'timed_out'
                            )),
  source_type   TEXT        NOT NULL CHECK (source_type IN ('camera', 'gallery')),
  s3_key        TEXT        NOT NULL,
  original_file_name TEXT   NOT NULL,
  mime_type     TEXT        NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/heic')),
  file_size_bytes INTEGER  NOT NULL,
  textract_job_id TEXT,
  error_message TEXT,
  retry_count   INTEGER     NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at  TIMESTAMPTZ
);

CREATE INDEX idx_scan_jobs_user_id ON scan_jobs(user_id);
CREATE INDEX idx_scan_jobs_status ON scan_jobs(status) WHERE status IN ('processing', 'pending_upload');
CREATE INDEX idx_scan_jobs_textract_job_id ON scan_jobs(textract_job_id) WHERE textract_job_id IS NOT NULL;

-- Trigger to auto-update updated_at
CREATE OR REPLACE FUNCTION update_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER scan_jobs_updated_at
  BEFORE UPDATE ON scan_jobs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- RLS
ALTER TABLE scan_jobs ENABLE ROW LEVEL SECURITY;

CREATE POLICY scan_jobs_user_policy ON scan_jobs
  USING (user_id = auth.uid());
