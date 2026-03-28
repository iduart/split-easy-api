import {
  SQSClient,
  ReceiveMessageCommand,
  DeleteMessageCommand,
} from '@aws-sdk/client-sqs';
import { FastifyInstance } from 'fastify';
import { ulid } from 'ulid';
import { getConfig } from '../config.js';
import { getExpenseAnalysisResult } from './textract.service.js';
import { normalizeExpenseResult } from './textract.normalizer.js';
import { progressManager } from './progress.service.js';
import {
  findScanJobByTextractJobId,
  updateScanJobStatus,
  insertReceipt,
  insertLineItems,
} from '../db/queries.js';

export class SqsConsumer {
  private client: SQSClient;
  private running = false;
  private app: FastifyInstance;

  constructor(app: FastifyInstance) {
    this.app = app;
    const config = getConfig();
    this.client = new SQSClient({ region: config.AWS_REGION });
  }

  start(): void {
    this.running = true;
    this.poll().catch((err) => {
      this.app.log.error(err, 'SQS consumer fatal error');
    });
    this.app.log.info('SQS consumer started');
  }

  stop(): void {
    this.running = false;
    this.app.log.info('SQS consumer stopping');
  }

  private async poll(): Promise<void> {
    const config = getConfig();

    while (this.running) {
      try {
        const response = await this.client.send(
          new ReceiveMessageCommand({
            QueueUrl: config.AWS_SQS_QUEUE_URL,
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: 20, // Long polling
            VisibilityTimeout: 60,
          }),
        );

        const messages = response.Messages ?? [];
        for (const message of messages) {
          try {
            await this.handleMessage(message.Body ?? '');
            // Delete message on success
            await this.client.send(
              new DeleteMessageCommand({
                QueueUrl: config.AWS_SQS_QUEUE_URL,
                ReceiptHandle: message.ReceiptHandle!,
              }),
            );
          } catch (err) {
            this.app.log.error(
              { err, messageId: message.MessageId },
              'Failed to process SQS message',
            );
            // Message will return to queue after visibility timeout
            // After 3 failures, SQS sends it to DLQ
          }
        }
      } catch (err) {
        this.app.log.error(err, 'SQS poll error');
        // Brief pause before retrying on connection errors
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  }

  private async handleMessage(body: string): Promise<void> {
    // SNS wraps the Textract notification in its own envelope
    const snsMessage = JSON.parse(body);
    const textractNotification = JSON.parse(snsMessage.Message ?? body);

    const textractJobId: string = textractNotification.JobId;
    const textractStatus: string = textractNotification.Status;

    this.app.log.info({ textractJobId, textractStatus }, 'Received Textract notification');

    // Find the scan job
    const scanJob = await findScanJobByTextractJobId(this.app.db, textractJobId);
    if (!scanJob) {
      this.app.log.warn({ textractJobId }, 'No scan job found for Textract job');
      return;
    }

    if (textractStatus !== 'SUCCEEDED') {
      await updateScanJobStatus(this.app.db, scanJob.id, 'failed', {
        error_message: `Textract job failed with status: ${textractStatus}`,
      });
      progressManager.onFailure(scanJob.id, 'Could not read receipt. Please try again.');
      return;
    }

    try {
      // Notify progress: Textract done, normalizing now
      await updateScanJobStatus(this.app.db, scanJob.id, 'normalizing');
      progressManager.onTextractComplete(scanJob.id);

      // Fetch full Textract result
      const textractResult = await getExpenseAnalysisResult(textractJobId);

      // Normalize
      const normalized = normalizeExpenseResult(
        textractResult.expenseDocuments,
        textractResult,
      );

      // Determine receipt status
      const receiptStatus = normalized.confidence < 0.7 ? 'needs_review' : 'completed';

      // Persist receipt
      const receiptId = ulid();
      await insertReceipt(this.app.db, {
        id: receiptId,
        scan_job_id: scanJob.id,
        user_id: scanJob.user_id,
        merchant_name: normalized.merchantName,
        merchant_address: normalized.merchantAddress,
        transaction_date: normalized.transactionDate,
        currency: normalized.currency,
        subtotal: normalized.subtotal,
        tax_total: normalized.taxTotal,
        tip_amount: normalized.tipAmount,
        total_amount: normalized.totalAmount,
        confidence: normalized.confidence,
        status: receiptStatus,
        raw_textract_response: normalized.rawResponse,
        warnings: normalized.warnings,
      });

      // Persist line items
      if (normalized.lineItems.length > 0) {
        await insertLineItems(
          this.app.db,
          normalized.lineItems.map((li) => ({
            id: li.id,
            receipt_id: receiptId,
            description: li.description,
            quantity: li.quantity,
            unit_price: li.unitPrice,
            total_price: li.totalPrice,
            confidence: li.confidence,
            sort_order: li.sortOrder,
          })),
        );
      }

      // Update scan job
      await updateScanJobStatus(this.app.db, scanJob.id, 'completed', {
        processed_at: new Date(),
      });

      // Notify progress: done
      progressManager.onNormalizationComplete(scanJob.id, receiptId);

      this.app.log.info(
        { scanId: scanJob.id, receiptId, itemCount: normalized.lineItems.length, confidence: normalized.confidence },
        'Receipt processed successfully',
      );
    } catch (err) {
      this.app.log.error({ err, scanId: scanJob.id }, 'Failed to normalize/persist receipt');
      await updateScanJobStatus(this.app.db, scanJob.id, 'failed', {
        error_message: err instanceof Error ? err.message : 'Normalization failed',
      });
      progressManager.onFailure(scanJob.id, 'Failed to process receipt data. Please try again.');
    }
  }
}
