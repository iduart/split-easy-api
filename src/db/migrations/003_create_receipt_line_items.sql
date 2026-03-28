-- Up Migration: Create receipt_line_items table

CREATE TABLE receipt_line_items (
  id          TEXT        PRIMARY KEY,
  receipt_id  TEXT        NOT NULL REFERENCES receipts(id) ON DELETE CASCADE,
  description TEXT        NOT NULL,
  quantity    INTEGER     NOT NULL DEFAULT 1,
  unit_price  INTEGER     NOT NULL,
  total_price INTEGER     NOT NULL,
  confidence  REAL        NOT NULL DEFAULT 0,
  sort_order  INTEGER     NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_line_items_receipt_id ON receipt_line_items(receipt_id);

-- RLS
ALTER TABLE receipt_line_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY line_items_user_policy ON receipt_line_items
  USING (receipt_id IN (SELECT id FROM receipts WHERE user_id = auth.uid()));
