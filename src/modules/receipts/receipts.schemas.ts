export const receiptIdParamSchema = {
  params: {
    type: 'object' as const,
    required: ['receiptId'],
    properties: {
      receiptId: { type: 'string' as const, minLength: 1 },
    },
  },
};

export const listReceiptsQuerySchema = {
  querystring: {
    type: 'object' as const,
    properties: {
      page: { type: 'number' as const, minimum: 1, default: 1 },
      limit: { type: 'number' as const, minimum: 1, maximum: 50, default: 20 },
    },
  },
};
