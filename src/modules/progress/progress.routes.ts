import { FastifyInstance, FastifyRequest } from 'fastify';
import { getScanJob } from '../../db/queries.js';
import { getReceipt } from '../../db/queries.js';
import { NotFoundError, ForbiddenError } from '../../utils/errors.js';
import { progressManager, statusToProgressEvent } from '../../services/progress.service.js';

interface ProgressParams {
  scanId: string;
}

interface ProgressQuery {
  token?: string;
}

export async function progressRoutes(app: FastifyInstance) {
  // GET /scans/:scanId/progress — SSE progress stream
  app.get<{ Params: ProgressParams; Querystring: ProgressQuery }>(
    '/:scanId/progress',
    {
      schema: {
        params: {
          type: 'object' as const,
          required: ['scanId'],
          properties: {
            scanId: { type: 'string' as const },
          },
        },
      },
      preHandler: [app.authenticate],
    },
    async (request, reply) => {
      const { scanId } = request.params;

      // Verify scan belongs to user
      const job = await getScanJob(app.db, scanId);
      if (!job) {
        throw new NotFoundError('scan', scanId);
      }
      if (job.user_id !== request.userId) {
        throw new ForbiddenError();
      }

      // Set up SSE headers
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no', // Disable nginx buffering
      });

      // Determine initial state from DB
      let receiptId: string | undefined;
      if (job.status === 'completed') {
        // Find the receipt for this scan
        const receiptRows = await app.db.query(
          'SELECT id FROM receipts WHERE scan_job_id = $1 AND deleted_at IS NULL LIMIT 1',
          [scanId],
        );
        receiptId = receiptRows.rows[0]?.id;
      }

      const initialState = statusToProgressEvent(job.status, receiptId);

      // If already completed or failed, send final state and close
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'timed_out') {
        reply.raw.write(`data: ${JSON.stringify(initialState)}\n\n`);
        reply.raw.end();
        return;
      }

      // Subscribe to live updates
      progressManager.subscribe(scanId, reply, initialState);

      // Don't call reply.send() — SSE keeps the connection open
      // Fastify needs to know we're handling the response manually
      return reply;
    },
  );
}
