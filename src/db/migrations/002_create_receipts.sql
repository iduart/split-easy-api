-- Up Migration: Create receipts table

CREATE TABLE receipts (
  id                    TEXT        PRIMARY KEY,
  scan_job_id           TEXT        NOT NULL REFERENCES scan_jobs(id),
  user_id               UUID        NOT NULL,
  merchant_name         TEXT,
  merchant_address      TEXT,
  transaction_date      DATE,
  currency              TEXT        NOT NULL DEFAULT 'USD',
  subtotal              INTEGER,
  tax_total             INTEGER,
  tip_amount            INTEGER,
  total_amount          INTEGER,
  confidence            REAL        NOT NULL DEFAULT 0,
  status                TEXT        NOT NULL DEFAULT 'completed'
                                    CHECK (status IN ('completed', 'needs_review')),
  raw_textract_response JSONB,
  warnings              TEXT[]      DEFAULT '{}',
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at            TIMESTAMPTZ
);

CREATE INDEX idx_receipts_user_id_created ON receipts(user_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX idx_receipts_scan_job_id ON receipts(scan_job_id);

-- RLS
ALTER TABLE receipts ENABLE ROW LEVEL SECURITY;

CREATE POLICY receipts_user_policy ON receipts
  USING (user_id = auth.uid());
