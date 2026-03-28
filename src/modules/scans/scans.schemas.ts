export const createScanSchema = {
  body: {
    type: 'object' as const,
    required: ['sourceType', 'fileName', 'mimeType', 'fileSize'],
    properties: {
      sourceType: { type: 'string' as const, enum: ['camera', 'gallery'] },
      fileName: { type: 'string' as const, pattern: '^[\\w\\-. ]+\\.(jpg|jpeg|png|heic)$' },
      mimeType: { type: 'string' as const, enum: ['image/jpeg', 'image/png', 'image/heic'] },
      fileSize: { type: 'number' as const, minimum: 1 },
    },
    additionalProperties: false,
  },
};

export const scanIdParamSchema = {
  params: {
    type: 'object' as const,
    required: ['scanId'],
    properties: {
      scanId: { type: 'string' as const, minLength: 1 },
    },
  },
};
