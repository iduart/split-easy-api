import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getConfig } from '../config.js';

let _client: S3Client | null = null;

function getClient(): S3Client {
  if (_client) return _client;
  const config = getConfig();
  _client = new S3Client({
    region: config.AWS_REGION,
    ...(config.AWS_S3_ENDPOINT ? { endpoint: config.AWS_S3_ENDPOINT, forcePathStyle: true } : {}),
  });
  return _client;
}

export function buildS3Key(userId: string, scanId: string, extension: string): string {
  return `receipt-images/${userId}/${scanId}.${extension}`;
}

export async function generatePresignedUploadUrl(
  s3Key: string,
  contentType: string,
  maxSizeBytes: number,
): Promise<{ uploadUrl: string; expiresIn: number }> {
  const config = getConfig();
  const expiresIn = 300; // 5 minutes

  const command = new PutObjectCommand({
    Bucket: config.AWS_S3_BUCKET,
    Key: s3Key,
    ContentType: contentType,
  });

  const uploadUrl = await getSignedUrl(getClient(), command, { expiresIn });

  return { uploadUrl, expiresIn };
}

export async function generatePresignedDownloadUrl(s3Key: string): Promise<string> {
  const config = getConfig();
  const command = new GetObjectCommand({
    Bucket: config.AWS_S3_BUCKET,
    Key: s3Key,
  });

  return getSignedUrl(getClient(), command, { expiresIn: 3600 }); // 1 hour
}

export async function objectExists(s3Key: string): Promise<boolean> {
  const config = getConfig();
  try {
    await getClient().send(
      new HeadObjectCommand({
        Bucket: config.AWS_S3_BUCKET,
        Key: s3Key,
      }),
    );
    return true;
  } catch {
    return false;
  }
}
