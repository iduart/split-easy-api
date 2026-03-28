import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(['development', 'staging', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  DATABASE_URL: z.string().url(),

  SUPABASE_URL: z.string().url(),
  SUPABASE_JWT_SECRET: z.string().min(1),

  AWS_REGION: z.string().default('us-east-1'),
  AWS_S3_BUCKET: z.string().min(1),
  AWS_S3_ENDPOINT: z.string().url().optional(),
  AWS_TEXTRACT_SNS_TOPIC_ARN: z.string().min(1),
  AWS_TEXTRACT_SNS_ROLE_ARN: z.string().min(1),
  AWS_SQS_QUEUE_URL: z.string().min(1),

  MAX_FILE_SIZE_BYTES: z.coerce.number().default(10_485_760),
  SCAN_RATE_LIMIT_PER_HOUR: z.coerce.number().default(10),
  SCAN_TIMEOUT_SECONDS: z.coerce.number().default(60),
});

export type Config = z.infer<typeof envSchema>;

let _config: Config | null = null;

export function loadConfig(): Config {
  if (_config) return _config;
  _config = envSchema.parse(process.env);
  return _config;
}

export function getConfig(): Config {
  if (!_config) throw new Error('Config not loaded. Call loadConfig() first.');
  return _config;
}
