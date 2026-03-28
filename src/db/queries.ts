import pg from 'pg';

// --- Scan Jobs ---

export interface ScanJobRow {
  id: string;
  user_id: string;
  status: string;
  source_type: string;
  s3_key: string;
  original_file_name: string;
  mime_type: string;
  file_size_bytes: number;
  textract_job_id: string | null;
  error_message: string | null;
  retry_count: number;
  created_at: Date;
  updated_at: Date;
  processed_at: Date | null;
}

export async function insertScanJob(
  pool: pg.Pool,
  job: Pick<ScanJobRow, 'id' | 'user_id' | 'source_type' | 's3_key' | 'original_file_name' | 'mime_type' | 'file_size_bytes'>,
): Promise<ScanJobRow> {
  const result = await pool.query<ScanJobRow>(
    `INSERT INTO scan_jobs (id, user_id, source_type, s3_key, original_file_name, mime_type, file_size_bytes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [job.id, job.user_id, job.source_type, job.s3_key, job.original_file_name, job.mime_type, job.file_size_bytes],
  );
  return result.rows[0];
}

export async function getScanJob(pool: pg.Pool, id: string): Promise<ScanJobRow | null> {
  const result = await pool.query<ScanJobRow>('SELECT * FROM scan_jobs WHERE id = $1', [id]);
  return result.rows[0] ?? null;
}

export async function getScanJobForUpdate(pool: pg.Pool, client: pg.PoolClient, id: string): Promise<ScanJobRow | null> {
  const result = await client.query<ScanJobRow>('SELECT * FROM scan_jobs WHERE id = $1 FOR UPDATE', [id]);
  return result.rows[0] ?? null;
}

export async function updateScanJobStatus(
  pool: pg.Pool,
  id: string,
  status: string,
  extra?: { textract_job_id?: string; error_message?: string; processed_at?: Date },
): Promise<void> {
  const sets = ['status = $2'];
  const params: unknown[] = [id, status];
  let idx = 3;

  if (extra?.textract_job_id !== undefined) {
    sets.push(`textract_job_id = $${idx++}`);
    params.push(extra.textract_job_id);
  }
  if (extra?.error_message !== undefined) {
    sets.push(`error_message = $${idx++}`);
    params.push(extra.error_message);
  }
  if (extra?.processed_at !== undefined) {
    sets.push(`processed_at = $${idx++}`);
    params.push(extra.processed_at);
  }

  await pool.query(`UPDATE scan_jobs SET ${sets.join(', ')} WHERE id = $1`, params);
}

export async function findScanJobByTextractJobId(pool: pg.Pool, textractJobId: string): Promise<ScanJobRow | null> {
  const result = await pool.query<ScanJobRow>(
    'SELECT * FROM scan_jobs WHERE textract_job_id = $1',
    [textractJobId],
  );
  return result.rows[0] ?? null;
}

export async function findTimedOutJobs(pool: pg.Pool, timeoutSeconds: number): Promise<ScanJobRow[]> {
  const result = await pool.query<ScanJobRow>(
    `SELECT * FROM scan_jobs
     WHERE status = 'processing'
       AND updated_at < now() - ($1 || ' seconds')::interval`,
    [timeoutSeconds],
  );
  return result.rows;
}

// --- Receipts ---

export interface ReceiptRow {
  id: string;
  scan_job_id: string;
  user_id: string;
  merchant_name: string | null;
  merchant_address: string | null;
  transaction_date: string | null;
  currency: string;
  subtotal: number | null;
  tax_total: number | null;
  tip_amount: number | null;
  total_amount: number | null;
  confidence: number;
  status: string;
  raw_textract_response: unknown;
  warnings: string[];
  created_at: Date;
  deleted_at: Date | null;
}

export async function insertReceipt(
  pool: pg.Pool,
  receipt: Omit<ReceiptRow, 'created_at' | 'deleted_at'>,
): Promise<ReceiptRow> {
  const result = await pool.query<ReceiptRow>(
    `INSERT INTO receipts (
       id, scan_job_id, user_id, merchant_name, merchant_address,
       transaction_date, currency, subtotal, tax_total, tip_amount,
       total_amount, confidence, status, raw_textract_response, warnings
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     RETURNING *`,
    [
      receipt.id, receipt.scan_job_id, receipt.user_id,
      receipt.merchant_name, receipt.merchant_address,
      receipt.transaction_date, receipt.currency,
      receipt.subtotal, receipt.tax_total, receipt.tip_amount,
      receipt.total_amount, receipt.confidence, receipt.status,
      JSON.stringify(receipt.raw_textract_response), receipt.warnings,
    ],
  );
  return result.rows[0];
}

export async function getReceipt(pool: pg.Pool, id: string, userId: string): Promise<ReceiptRow | null> {
  const result = await pool.query<ReceiptRow>(
    'SELECT * FROM receipts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL',
    [id, userId],
  );
  return result.rows[0] ?? null;
}

export interface ReceiptListItem {
  id: string;
  merchant_name: string | null;
  total_amount: number | null;
  currency: string;
  transaction_date: string | null;
  status: string;
  confidence: number;
  created_at: Date;
  item_count: number;
}

export async function listReceipts(
  pool: pg.Pool,
  userId: string,
  page: number,
  limit: number,
): Promise<{ data: ReceiptListItem[]; total: number }> {
  const offset = (page - 1) * limit;

  const [dataResult, countResult] = await Promise.all([
    pool.query<ReceiptListItem>(
      `SELECT
         r.id, r.merchant_name, r.total_amount, r.currency,
         r.transaction_date, r.status, r.confidence, r.created_at,
         COALESCE(COUNT(rli.id), 0)::int AS item_count
       FROM receipts r
       LEFT JOIN receipt_line_items rli ON rli.receipt_id = r.id
       WHERE r.user_id = $1 AND r.deleted_at IS NULL
       GROUP BY r.id
       ORDER BY r.created_at DESC
       LIMIT $2 OFFSET $3`,
      [userId, limit, offset],
    ),
    pool.query<{ count: string }>(
      'SELECT COUNT(*) as count FROM receipts WHERE user_id = $1 AND deleted_at IS NULL',
      [userId],
    ),
  ]);

  return {
    data: dataResult.rows,
    total: parseInt(countResult.rows[0].count, 10),
  };
}

export async function softDeleteReceipt(pool: pg.Pool, id: string, userId: string): Promise<boolean> {
  const result = await pool.query(
    'UPDATE receipts SET deleted_at = now() WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL',
    [id, userId],
  );
  return (result.rowCount ?? 0) > 0;
}

// --- Receipt Line Items ---

export interface LineItemRow {
  id: string;
  receipt_id: string;
  description: string;
  quantity: number;
  unit_price: number;
  total_price: number;
  confidence: number;
  sort_order: number;
  created_at: Date;
}

export async function insertLineItems(pool: pg.Pool, items: Omit<LineItemRow, 'created_at'>[]): Promise<void> {
  if (items.length === 0) return;

  const values: unknown[] = [];
  const placeholders: string[] = [];

  items.forEach((item, i) => {
    const offset = i * 7;
    placeholders.push(
      `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7})`,
    );
    values.push(item.id, item.receipt_id, item.description, item.quantity, item.unit_price, item.total_price, item.confidence);
  });

  await pool.query(
    `INSERT INTO receipt_line_items (id, receipt_id, description, quantity, unit_price, total_price, confidence)
     VALUES ${placeholders.join(', ')}`,
    values,
  );
}

export async function getLineItems(pool: pg.Pool, receiptId: string): Promise<LineItemRow[]> {
  const result = await pool.query<LineItemRow>(
    'SELECT * FROM receipt_line_items WHERE receipt_id = $1 ORDER BY sort_order',
    [receiptId],
  );
  return result.rows;
}
