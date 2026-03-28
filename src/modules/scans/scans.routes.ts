import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createScanSchema, scanIdParamSchema } from './scans.schemas.js';
import { createScan, processScan } from './scans.service.js';
import type { CreateScanBody, ScanIdParams } from './scans.types.js';

export async function scanRoutes(app: FastifyInstance) {
  // POST /scans — Create scan job & get presigned upload URL
  app.post<{ Body: CreateScanBody }>(
    '/',
    {
      schema: createScanSchema,
      preHandler: [app.authenticate],
    },
    async (request, reply) => {
      const result = await createScan(app, request.userId, request.body);
      return reply.status(201).send(result);
    },
  );

  // POST /scans/:scanId/process — Trigger Textract processing
  app.post<{ Params: ScanIdParams }>(
    '/:scanId/process',
    {
      schema: scanIdParamSchema,
      preHandler: [app.authenticate],
    },
    async (request, reply) => {
      const result = await processScan(app, request.userId, request.params.scanId);
      return reply.status(202).send(result);
    },
  );
}
