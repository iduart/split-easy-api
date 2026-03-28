import { FastifyInstance } from 'fastify';
import { ulid } from 'ulid';
import { getConfig } from '../../config.js';
import { ValidationError, NotFoundError, ForbiddenError, ConflictError } from '../../utils/errors.js';
import { buildS3Key, generatePresignedUploadUrl, objectExists } from '../../services/s3.service.js';
import { startExpenseAnalysis } from '../../services/textract.service.js';
import { progressManager } from '../../services/progress.service.js';
import { insertScanJob, getScanJob, updateScanJobStatus } from '../../db/queries.js';
import type { CreateScanBody, CreateScanResponse, ProcessScanResponse } from './scans.types.js';

export async function createScan(
  app: FastifyInstance,
  userId: string,
  body: CreateScanBody,
): Promise<CreateScanResponse> {
  const config = getConfig();

  // Validate file size
  if (body.fileSize > config.MAX_FILE_SIZE_BYTES) {
    throw new ValidationError(`File size exceeds maximum of ${config.MAX_FILE_SIZE_BYTES} bytes`);
  }

  const scanId = ulid();
  const extension = body.fileName.split('.').pop() ?? 'jpg';
  const s3Key = buildS3Key(userId, scanId, extension);

  // Generate presigned upload URL
  const { uploadUrl, expiresIn } = await generatePresignedUploadUrl(
    s3Key,
    body.mimeType,
    config.MAX_FILE_SIZE_BYTES,
  );

  // Insert scan job
  await insertScanJob(app.db, {
    id: scanId,
    user_id: userId,
    source_type: body.sourceType,
    s3_key: s3Key,
    original_file_name: body.fileName,
    mime_type: body.mimeType,
    file_size_bytes: body.fileSize,
  });

  app.log.info({ scanId, userId, sourceType: body.sourceType }, 'Scan job created');

  return {
    scanId,
    uploadUrl,
    uploadHeaders: {
      'Content-Type': body.mimeType,
    },
    expiresIn,
  };
}

export async function processScan(
  app: FastifyInstance,
  userId: string,
  scanId: string,
): Promise<ProcessScanResponse> {
  // Fetch scan job
  const job = await getScanJob(app.db, scanId);

  if (!job) {
    throw new NotFoundError('scan', scanId);
  }

  if (job.user_id !== userId) {
    throw new ForbiddenError();
  }

  // Idempotency: if already processing or completed, return current status
  if (job.status === 'processing' || job.status === 'normalizing') {
    return { scanId, status: job.status, message: 'Receipt is already being processed' };
  }
  if (job.status === 'completed') {
    return { scanId, status: 'completed', message: 'Receipt has already been processed' };
  }

  if (job.status !== 'pending_upload' && job.status !== 'uploaded') {
    throw new ConflictError(`Scan is in ${job.status} status and cannot be processed`);
  }

  // Verify image exists in S3
  const exists = await objectExists(job.s3_key);
  if (!exists) {
    throw new ValidationError('Image has not been uploaded yet. Please upload the image first.');
  }

  // Mark as uploaded if still pending
  if (job.status === 'pending_upload') {
    await updateScanJobStatus(app.db, scanId, 'uploaded');
  }

  // Start Textract
  const textractJobId = await startExpenseAnalysis(job.s3_key);

  // Update status to processing
  await updateScanJobStatus(app.db, scanId, 'processing', { textract_job_id: textractJobId });

  // Notify progress subscribers
  progressManager.onProcessingStarted(scanId);

  app.log.info({ scanId, textractJobId }, 'Textract analysis started');

  return {
    scanId,
    status: 'processing',
    message: 'Receipt processing started',
  };
}
