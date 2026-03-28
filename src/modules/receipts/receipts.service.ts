import { FastifyInstance } from 'fastify';
import { NotFoundError } from '../../utils/errors.js';
import { generatePresignedDownloadUrl } from '../../services/s3.service.js';
import {
  getReceipt as getReceiptRow,
  getLineItems,
  listReceipts as listReceiptRows,
  softDeleteReceipt,
  getScanJob,
} from '../../db/queries.js';
import type {
  ReceiptResponse,
  PaginatedReceiptsResponse,
  ReceiptListItemResponse,
} from './receipts.types.js';

export async function getReceiptById(
  app: FastifyInstance,
  receiptId: string,
  userId: string,
): Promise<ReceiptResponse> {
  const receipt = await getReceiptRow(app.db, receiptId, userId);
  if (!receipt) {
    throw new NotFoundError('receipt', receiptId);
  }

  // Get line items
  const lineItems = await getLineItems(app.db, receiptId);

  // Get image URL from scan job
  const scanJob = await getScanJob(app.db, receipt.scan_job_id);
  let imageUrl = '';
  if (scanJob) {
    imageUrl = await generatePresignedDownloadUrl(scanJob.s3_key);
  }

  return {
    id: receipt.id,
    scanId: receipt.scan_job_id,
    merchantName: receipt.merchant_name,
    merchantAddress: receipt.merchant_address,
    transactionDate: receipt.transaction_date,
    currency: receipt.currency,
    subtotal: receipt.subtotal,
    taxTotal: receipt.tax_total,
    tipAmount: receipt.tip_amount,
    totalAmount: receipt.total_amount,
    confidence: receipt.confidence,
    status: receipt.status,
    warnings: receipt.warnings,
    lineItems: lineItems.map((li) => ({
      id: li.id,
      description: li.description,
      quantity: li.quantity,
      unitPrice: li.unit_price,
      totalPrice: li.total_price,
      confidence: li.confidence,
    })),
    imageUrl,
    createdAt: receipt.created_at.toISOString(),
  };
}

export async function getReceiptList(
  app: FastifyInstance,
  userId: string,
  page: number,
  limit: number,
): Promise<PaginatedReceiptsResponse> {
  const { data, total } = await listReceiptRows(app.db, userId, page, limit);

  return {
    data: data.map(
      (r): ReceiptListItemResponse => ({
        id: r.id,
        merchantName: r.merchant_name,
        totalAmount: r.total_amount,
        currency: r.currency,
        transactionDate: r.transaction_date,
        status: r.status,
        itemCount: r.item_count,
        createdAt: r.created_at.toISOString(),
      }),
    ),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function deleteReceipt(
  app: FastifyInstance,
  receiptId: string,
  userId: string,
): Promise<void> {
  const deleted = await softDeleteReceipt(app.db, receiptId, userId);
  if (!deleted) {
    throw new NotFoundError('receipt', receiptId);
  }
}
