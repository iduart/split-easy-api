import Fastify, { FastifyError } from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { loadConfig } from './config.js';
import { createLogger } from './utils/logger.js';
import { AppError } from './utils/errors.js';
import authPlugin from './plugins/auth.js';
import dbPlugin from './plugins/db.js';
import { scanRoutes } from './modules/scans/scans.routes.js';
import { receiptRoutes } from './modules/receipts/receipts.routes.js';
import { progressRoutes } from './modules/progress/progress.routes.js';
import { SqsConsumer } from './services/sqs.consumer.js';

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);

  const app = Fastify({
    logger,
    genReqId: () => crypto.randomUUID(),
  });

  // --- Plugins ---

  await app.register(cors, {
    origin: true,
    credentials: true,
  });

  await app.register(rateLimit, {
    max: 60,
    timeWindow: '1 minute',
  });

  await app.register(authPlugin);
  await app.register(dbPlugin);

  // --- Error Handler ---

  app.setErrorHandler((error: FastifyError | AppError, request, reply) => {
    if (error instanceof AppError) {
      return reply.status(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
          statusCode: error.statusCode,
        },
      });
    }

    const fastifyError = error as FastifyError;

    // Fastify validation errors
    if (fastifyError.validation) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: fastifyError.message,
          statusCode: 400,
        },
      });
    }

    // Rate limit errors
    if (fastifyError.statusCode === 429) {
      return reply.status(429).send({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: 'Too many requests',
          statusCode: 429,
        },
      });
    }

    request.log.error(error, 'Unhandled error');
    return reply.status(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
        statusCode: 500,
      },
    });
  });

  // --- Health Check ---

  app.get('/health', async () => ({ status: 'ok', timestamp: new Date().toISOString() }));

  // --- Routes ---

  await app.register(scanRoutes, { prefix: '/scans' });
  await app.register(receiptRoutes, { prefix: '/receipts' });
  await app.register(progressRoutes, { prefix: '/scans' });

  // --- Start Server ---

  await app.listen({ port: config.PORT, host: '0.0.0.0' });

  // --- Start SQS Consumer ---

  const sqsConsumer = new SqsConsumer(app);
  sqsConsumer.start();

  // --- Graceful Shutdown ---

  const shutdown = async (signal: string) => {
    app.log.info(`Received ${signal}, shutting down`);
    sqsConsumer.stop();
    await app.close();
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
