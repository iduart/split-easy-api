import { FastifyInstance } from 'fastify';
import { receiptIdParamSchema, listReceiptsQuerySchema } from './receipts.schemas.js';
import { getReceiptById, getReceiptList, deleteReceipt } from './receipts.service.js';
import type { ReceiptIdParams, ListReceiptsQuery } from './receipts.types.js';

export async function receiptRoutes(app: FastifyInstance) {
  // GET /receipts — List receipts with pagination
  app.get<{ Querystring: ListReceiptsQuery }>(
    '/',
    {
      schema: listReceiptsQuerySchema,
      preHandler: [app.authenticate],
    },
    async (request, reply) => {
      const page = request.query.page ?? 1;
      const limit = request.query.limit ?? 20;
      const result = await getReceiptList(app, request.userId, page, limit);
      return reply.send(result);
    },
  );

  // GET /receipts/:receiptId — Get single receipt with line items
  app.get<{ Params: ReceiptIdParams }>(
    '/:receiptId',
    {
      schema: receiptIdParamSchema,
      preHandler: [app.authenticate],
    },
    async (request, reply) => {
      const result = await getReceiptById(app, request.params.receiptId, request.userId);
      return reply.send(result);
    },
  );

  // DELETE /receipts/:receiptId — Soft delete a receipt
  app.delete<{ Params: ReceiptIdParams }>(
    '/:receiptId',
    {
      schema: receiptIdParamSchema,
      preHandler: [app.authenticate],
    },
    async (request, reply) => {
      await deleteReceipt(app, request.params.receiptId, request.userId);
      return reply.status(204).send();
    },
  );
}
