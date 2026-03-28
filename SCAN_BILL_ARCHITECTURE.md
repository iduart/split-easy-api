# Scan Bill — Complete Backend Architecture & Implementation Plan

---

## 1. EXECUTIVE SUMMARY

**Recommended Architecture:** A lightweight **Fastify + Node.js** backend deployed on **AWS ECS Fargate** behind an ALB, using **S3 presigned URLs** for direct mobile-to-storage image upload, **Amazon Textract async API** for receipt extraction, **SQS** for job orchestration, **Server-Sent Events (SSE)** for real-time progress streaming to the mobile app, and **Supabase PostgreSQL** for persistence (leveraging the same Supabase instance already planned for auth).

**Key services:**
- **Supabase Auth** — JWT-based authentication (already planned)
- **Fastify backend** — API gateway, job orchestration, Textract normalization
- **Amazon S3** — Receipt image storage
- **Amazon Textract** — OCR + structured receipt extraction
- **Amazon SNS + SQS** — Async Textract completion notifications
- **Supabase PostgreSQL** — Application data (scan jobs, receipts, line items)
- **SSE** — Real-time progress to mobile loading screen

**Why this design:**
- Presigned URLs eliminate the backend as a bandwidth bottleneck for large images.
- Textract async API is mandatory for receipts >1 page and provides a completion callback via SNS→SQS instead of polling.
- SSE is simpler than WebSockets for unidirectional progress (server→client), requires no extra infrastructure, and works natively with `EventSource` on React Native.
- Supabase PostgreSQL avoids spinning up a separate database—auth and application data live in the same managed instance with RLS.
- Fastify is chosen over Express for its schema-based validation, 2–3x throughput, and first-class TypeScript support. NestJS adds unnecessary abstraction for a focused microservice.

---

## 2. SYSTEM ARCHITECTURE

### Components

| Component | Role |
|---|---|
| **React Native App** | Camera/gallery capture, image upload via presigned URL, SSE subscription for progress, bill claiming UI |
| **Fastify Backend** | REST API, generates presigned upload URLs, creates scan jobs, triggers Textract, normalizes extraction results, streams progress via SSE |
| **Supabase Auth** | JWT issuance, token refresh, user management |
| **Supabase PostgreSQL** | `scan_jobs`, `receipts`, `receipt_line_items` tables, RLS policies |
| **Amazon S3** | Stores receipt images (originals). Lifecycle policy moves to IA after 90 days |
| **Amazon Textract** | Async `AnalyzeExpense` API for structured receipt/invoice extraction |
| **Amazon SNS** | Receives Textract job completion notification |
| **Amazon SQS** | Backend consumes Textract completion events from SNS |

### Architecture Diagram

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           REACT NATIVE APP                                  │
│                                                                             │
│  ┌──────────┐  ┌──────────┐  ┌──────────────────┐  ┌────────────────────┐  │
│  │ Camera   │  │ Gallery  │  │ ProcessingReceipt│  │ ClaimItems /       │  │
│  │ Capture  │  │ Import   │  │ Screen (SSE sub) │  │ PerPersonTotals    │  │
│  └────┬─────┘  └────┬─────┘  └────────┬─────────┘  └────────────────────┘  │
│       │              │                 │                                     │
│       └──────┬───────┘                 │  SSE: progress events              │
│              │                         │                                     │
└──────────────┼─────────────────────────┼─────────────────────────────────────┘
               │                         │
               │ 1. POST /scans          │ 5. GET /scans/:id/progress (SSE)
               │    → get presigned URL  │
               │                         │
               │ 2. PUT presigned URL    │
               │    (direct to S3)       │
               │                         │
               │ 3. POST /scans/:id/process
               │                         │
┌──────────────▼─────────────────────────▼─────────────────────────────────────┐
│                         FASTIFY BACKEND (ECS Fargate)                        │
│                                                                              │
│  ┌─────────────┐  ┌──────────────┐  ┌────────────┐  ┌───────────────────┐   │
│  │ Auth        │  │ Scan         │  │ Progress   │  │ History           │   │
│  │ Middleware  │  │ Controller   │  │ SSE Mgr    │  │ Controller        │   │
│  │ (JWT)       │  │              │  │            │  │                   │   │
│  └─────────────┘  └──────┬───────┘  └─────┬──────┘  └───────────────────┘   │
│                          │                │                                   │
│  ┌───────────────────────▼────────────────▼──────────────────────────────┐   │
│  │                     Textract Service                                   │   │
│  │  - startExpenseAnalysis()                                             │   │
│  │  - normalizeExpenseResult()                                           │   │
│  │  - handleCompletion() ← SQS consumer                                 │   │
│  └───────────────────────────────────────────────────────────────────────┘   │
│                                                                              │
│  ┌────────────────────────────┐  ┌────────────────────────────────────────┐  │
│  │  SQS Consumer (poll loop) │  │  Supabase Client (pg)                  │  │
│  └────────────┬───────────────┘  └────────────────────────────────────────┘  │
│               │                                                              │
└───────────────┼──────────────────────────────────────────────────────────────┘
                │
    ┌───────────▼───────────┐       ┌──────────────────┐
    │   Amazon SQS Queue    │◄──────│   Amazon SNS     │
    │   (textract-results)  │       │   (textract-topic)│
    └───────────────────────┘       └────────┬─────────┘
                                             │
                                    ┌────────▼─────────┐
                                    │  Amazon Textract  │
                                    │  (AnalyzeExpense) │
                                    └────────┬─────────┘
                                             │
                                    ┌────────▼─────────┐
                                    │   Amazon S3       │
                                    │   (receipt-images)│
                                    └──────────────────┘
```

---

## 3. REQUEST FLOW / SEQUENCE FLOWS

### Flow 1: User takes photo or picks from gallery

Both paths converge to the same upload flow. The only difference is the `sourceType` field (`camera` | `gallery`).

```
Mobile                          Backend                     S3              Textract        SQS
  │                                │                         │                │              │
  │ 1. POST /scans                 │                         │                │              │
  │   { sourceType, fileName,      │                         │                │              │
  │     mimeType, fileSize }       │                         │                │              │
  │ ──────────────────────────────►│                         │                │              │
  │                                │                         │                │              │
  │                                │ 2. Generate presigned   │                │              │
  │                                │    PUT URL for S3       │                │              │
  │                                │ ───────────────────────►│                │              │
  │                                │                         │                │              │
  │                                │ 3. Insert scan_job      │                │              │
  │                                │    status=pending_upload│                │              │
  │                                │    into Supabase PG     │                │              │
  │                                │                         │                │              │
  │ 4. Response:                   │                         │                │              │
  │   { scanId, uploadUrl,         │                         │                │              │
  │     uploadFields }             │                         │                │              │
  │ ◄──────────────────────────────│                         │                │              │
  │                                │                         │                │              │
  │ 5. PUT image directly to S3    │                         │                │              │
  │ ──────────────────────────────────────────────────────────►               │              │
  │                                │                         │                │              │
  │ 6. POST /scans/:id/process     │                         │                │              │
  │ ──────────────────────────────►│                         │                │              │
  │                                │ 7. Verify image exists  │                │              │
  │                                │    in S3 (HEAD object)  │                │              │
  │                                │ ───────────────────────►│                │              │
  │                                │                         │                │              │
  │                                │ 8. Call Textract         │                │              │
  │                                │    startExpenseAnalysis  │                │              │
  │                                │ ────────────────────────────────────────►│              │
  │                                │                         │                │              │
  │                                │ 9. Update scan_job      │                │              │
  │                                │    status=processing    │                │              │
  │                                │    textract_job_id=X    │                │              │
  │                                │                         │                │              │
  │ 10. Response: { status: 'processing' }                   │                │              │
  │ ◄──────────────────────────────│                         │                │              │
  │                                │                         │                │              │
  │ 11. GET /scans/:id/progress    │                         │                │              │
  │     (SSE connection)           │                         │                │              │
  │ ──────────────────────────────►│                         │                │              │
  │                                │                         │                │              │
  │ ◄─── SSE: { stage: 'processing', progress: 40 }         │                │              │
  │                                │                         │                │              │
  │                                │                         │    Textract    │              │
  │                                │                         │    completes   │              │
  │                                │                         │    ───────────►│              │
  │                                │                         │                │              │
  │                                │                         │        SNS → SQS notification │
  │                                │                         │                │──────────────►│
  │                                │                         │                │              │
  │                                │ 12. SQS consumer picks  │                │              │
  │                                │     up completion msg   │                │              │
  │                                │ ◄─────────────────────────────────────────────────────── │
  │                                │                         │                │              │
  │                                │ 13. getExpenseAnalysis   │                │              │
  │                                │     fetch full result   │                │              │
  │                                │ ────────────────────────────────────────►│              │
  │                                │                         │                │              │
  │                                │ 14. Normalize result     │                │              │
  │                                │     Insert receipt +    │                │              │
  │                                │     line_items into PG  │                │              │
  │                                │                         │                │              │
  │                                │ 15. Update scan_job     │                │              │
  │                                │     status=completed    │                │              │
  │                                │                         │                │              │
  │ ◄─── SSE: { stage: 'completed', progress: 100, receiptId } │             │              │
  │                                │                         │                │              │
  │ 16. GET /receipts/:id          │                         │                │              │
  │ ──────────────────────────────►│                         │                │              │
  │                                │                         │                │              │
  │ 17. Full receipt + items       │                         │                │              │
  │ ◄──────────────────────────────│                         │                │              │
```

### Flow 2: Receipt history retrieval

```
Mobile                          Backend
  │                                │
  │ GET /receipts?page=1&limit=20  │
  │ ──────────────────────────────►│
  │                                │ Query receipts WHERE user_id = auth.uid
  │                                │ ORDER BY created_at DESC
  │ ◄──────────────────────────────│
  │ { data: [...], pagination }    │
```

---

## 4. BACKEND DESIGN

### Framework: Fastify

**Why Fastify over alternatives:**
- **vs Express:** 2–3x faster, built-in schema validation via JSON Schema, native TypeScript support, structured plugin system.
- **vs NestJS:** NestJS is excellent for large multi-domain backends but adds DI overhead, decorators, and module boilerplate that is excessive for a focused microservice with ~6 endpoints. Fastify gives the same type safety without the ceremony.
- **vs Hono/serverless:** Lambda cold starts hurt SSE connections. Fargate gives persistent connections needed for SSE.

### Project Structure

```
backend/
├── src/
│   ├── server.ts                    # Fastify instance, plugin registration
│   ├── config.ts                    # Env validation (via @fastify/env)
│   ├── plugins/
│   │   ├── auth.ts                  # JWT verification (Supabase JWKS)
│   │   ├── supabase.ts              # Supabase client decorator
│   │   └── cors.ts                  # CORS config
│   ├── modules/
│   │   ├── scans/
│   │   │   ├── scans.routes.ts      # Route definitions
│   │   │   ├── scans.controller.ts  # Request handlers
│   │   │   ├── scans.service.ts     # Business logic
│   │   │   ├── scans.schemas.ts     # JSON Schema for validation
│   │   │   └── scans.types.ts       # TypeScript interfaces
│   │   ├── receipts/
│   │   │   ├── receipts.routes.ts
│   │   │   ├── receipts.controller.ts
│   │   │   ├── receipts.service.ts
│   │   │   ├── receipts.schemas.ts
│   │   │   └── receipts.types.ts
│   │   └── progress/
│   │       ├── progress.routes.ts
│   │       ├── progress.service.ts  # SSE connection manager
│   │       └── progress.types.ts
│   ├── services/
│   │   ├── textract.service.ts      # AWS Textract integration
│   │   ├── textract.normalizer.ts   # Raw → structured receipt
│   │   ├── s3.service.ts            # S3 presigned URL generation
│   │   └── sqs.consumer.ts          # SQS polling for Textract results
│   ├── db/
│   │   ├── migrations/              # SQL migration files
│   │   │   ├── 001_create_scan_jobs.sql
│   │   │   ├── 002_create_receipts.sql
│   │   │   └── 003_create_receipt_line_items.sql
│   │   └── queries.ts               # Typed query helpers
│   └── utils/
│       ├── errors.ts                # AppError classes
│       └── logger.ts                # Pino logger config
├── test/
│   ├── scans.test.ts
│   ├── receipts.test.ts
│   └── textract.normalizer.test.ts
├── infra/                           # AWS CDK
│   ├── bin/app.ts
│   ├── lib/
│   │   ├── network-stack.ts
│   │   ├── storage-stack.ts
│   │   ├── compute-stack.ts
│   │   ├── queue-stack.ts
│   │   └── monitoring-stack.ts
│   └── cdk.json
├── Dockerfile
├── docker-compose.yml               # Local dev (PG + LocalStack)
├── .env.example
├── package.json
└── tsconfig.json
```

### API Design

#### `POST /scans` — Create scan job & get upload URL

**Auth:** Required (Bearer JWT)

```jsonc
// Request
{
  "sourceType": "camera",        // "camera" | "gallery"
  "fileName": "IMG_2024.jpg",
  "mimeType": "image/jpeg",      // "image/jpeg" | "image/png" | "image/heic"
  "fileSize": 2048576            // bytes, max 10MB
}

// Response 201
{
  "scanId": "scan_01HX...",
  "uploadUrl": "https://s3.amazonaws.com/splitasy-receipts/...",
  "uploadHeaders": {
    "Content-Type": "image/jpeg",
    "x-amz-meta-scan-id": "scan_01HX..."
  },
  "expiresIn": 300
}
```

**Validation:**
- `mimeType` must be one of: `image/jpeg`, `image/png`, `image/heic`
- `fileSize` must be ≤ 10 MB (10,485,760 bytes)
- `fileName` must match `^[\w\-. ]+\.(jpg|jpeg|png|heic)$`

#### `POST /scans/:scanId/process` — Trigger Textract processing

**Auth:** Required

```jsonc
// Request: empty body

// Response 202
{
  "scanId": "scan_01HX...",
  "status": "processing",
  "message": "Receipt processing started"
}
```

**Validation:**
- Scan must belong to authenticated user
- Scan must be in `pending_upload` or `uploaded` status
- Image must exist in S3 (HEAD check)

#### `GET /scans/:scanId/progress` — SSE progress stream

**Auth:** Required (via query param `token` for SSE compatibility)

```
GET /scans/scan_01HX.../progress?token=eyJ...

// SSE Response (text/event-stream)
data: {"stage":"uploading","progress":10,"message":"Preparing receipt..."}

data: {"stage":"processing","progress":40,"message":"Extracting line items..."}

data: {"stage":"normalizing","progress":80,"message":"Calculating totals..."}

data: {"stage":"completed","progress":100,"receiptId":"rcpt_01HX..."}
```

#### `GET /receipts/:receiptId` — Get processed receipt

**Auth:** Required

```jsonc
// Response 200
{
  "id": "rcpt_01HX...",
  "scanId": "scan_01HX...",
  "merchantName": "Crepes & Waffles",
  "merchantAddress": "Calle 85 #15-21, Bogotá",
  "transactionDate": "2026-03-28",
  "currency": "COP",
  "subtotal": 256000,
  "taxTotal": 25600,
  "tipAmount": 0,
  "totalAmount": 281600,
  "confidence": 0.94,
  "lineItems": [
    {
      "id": "li_01HX...",
      "name": "Crepe de Pollo",
      "quantity": 2,
      "unitPrice": 42000,
      "totalPrice": 84000,
      "confidence": 0.97
    },
    {
      "id": "li_02HX...",
      "name": "Limonada Natural",
      "quantity": 3,
      "unitPrice": 12000,
      "totalPrice": 36000,
      "confidence": 0.91
    }
  ],
  "imageUrl": "https://...",  // Temporary signed URL, 1hr expiry
  "createdAt": "2026-03-28T14:30:00Z"
}
```

#### `GET /receipts` — List receipt history

**Auth:** Required

```jsonc
// Query params: ?page=1&limit=20

// Response 200
{
  "data": [
    {
      "id": "rcpt_01HX...",
      "merchantName": "Crepes & Waffles",
      "totalAmount": 281600,
      "currency": "COP",
      "itemCount": 6,
      "transactionDate": "2026-03-28",
      "status": "completed",
      "createdAt": "2026-03-28T14:30:00Z"
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 47,
    "totalPages": 3
  }
}
```

#### `DELETE /receipts/:receiptId` — Soft delete a receipt

**Auth:** Required

```jsonc
// Response 204 (no content)
```

### Error Handling Strategy

All errors return a consistent envelope:

```jsonc
{
  "error": {
    "code": "SCAN_NOT_FOUND",
    "message": "Scan job scan_01HX... not found",
    "statusCode": 404
  }
}
```

Error codes are typed enums. The backend uses a custom `AppError` class:

```typescript
class AppError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
```

Fastify's `setErrorHandler` catches all thrown `AppError` instances and serializes them. Unhandled errors return a generic 500 with a correlation ID for debugging.

### Retry Strategy

- **Textract calls:** Retried up to 3 times with exponential backoff (1s, 2s, 4s) for throttling errors (via AWS SDK built-in retry).
- **SQS message processing:** If normalization fails, the message returns to the queue (visibility timeout). After 3 failures, it moves to a dead-letter queue (DLQ) for manual inspection.
- **Presigned URL generation:** No retry needed (local AWS SDK operation).

### Idempotency

- `POST /scans` generates a unique `scanId` server-side. If the client retries due to a network blip, the same `scanId` won't be reused (the client gets a new one). The previous orphaned scan is cleaned up by a daily cron.
- `POST /scans/:id/process` is idempotent: if the scan is already in `processing` or `completed` status, it returns the current state instead of re-triggering Textract. This is enforced with a status check + row-level lock (`SELECT ... FOR UPDATE`).

### Logging and Observability

- **Logger:** Pino (Fastify's default, structured JSON).
- **Request tracing:** Every request gets a `requestId` (UUID) injected by Fastify, propagated to all log entries.
- **Correlation:** `scanId` is added to the logger context for all scan-related operations.
- **Log levels:** `info` for request/response lifecycle, `warn` for retries and low-confidence extractions, `error` for failures.
- **Metrics:** Custom CloudWatch metrics emitted for: scan job duration, Textract latency, extraction confidence distribution, error rates.
- **Alerting:** CloudWatch alarms on error rate >5% over 5 minutes, DLQ depth >0.

---

## 5. AWS TEXTRACT INTEGRATION DESIGN

### API Choice: `AnalyzeExpense` (Async)

**Why `AnalyzeExpense`:**
- Purpose-built for receipts and invoices—extracts merchant name, line items, prices, taxes, totals, and date as structured fields, not raw OCR text.
- Returns `ExpenseDocuments` with `SummaryFields` (merchant, total, tax, date) and `LineItemGroups` (individual items with description, quantity, price).
- Confidence scores per field enable downstream quality decisions.

**Why async over sync:**
- Sync `AnalyzeExpense` has a 10-second timeout and 5 MB file size limit.
- Async supports files up to 500 MB, processes in background, and notifies via SNS when done.
- Real receipts with high-resolution photos routinely exceed 5 seconds of processing time.
- Async enables the SSE progress pattern—the backend is free to emit intermediate progress events while Textract works.

### Integration Flow

```typescript
// textract.service.ts

async startAnalysis(s3Key: string): Promise<string> {
  const response = await textractClient.send(
    new StartExpenseAnalysisCommand({
      DocumentLocation: {
        S3Object: {
          Bucket: config.S3_BUCKET,
          Name: s3Key,
        },
      },
      NotificationChannel: {
        SNSTopicArn: config.TEXTRACT_SNS_TOPIC_ARN,
        RoleArn: config.TEXTRACT_SNS_ROLE_ARN,
      },
      OutputConfig: {
        S3Bucket: config.S3_BUCKET,
        S3Prefix: 'textract-output/',
      },
    }),
  );
  return response.JobId!;
}

async getAnalysisResult(jobId: string): Promise<ExpenseAnalysisResult> {
  const response = await textractClient.send(
    new GetExpenseAnalysisCommand({ JobId: jobId }),
  );
  return response;
}
```

### Normalization: Raw → App-Friendly

The `textract.normalizer.ts` module converts Textract's verbose response into the clean receipt structure the app expects.

```typescript
// textract.normalizer.ts

interface NormalizedReceipt {
  merchantName: string | null;
  merchantAddress: string | null;
  transactionDate: string | null;    // ISO date
  currency: string;                  // Detected or default
  subtotal: number | null;
  taxTotal: number | null;
  tipAmount: number | null;
  totalAmount: number | null;
  confidence: number;                // Average across all fields
  lineItems: NormalizedLineItem[];
  rawResponse: object;               // Stored for debugging/reprocessing
  warnings: string[];                // Low-confidence fields, missing data
}

interface NormalizedLineItem {
  description: string;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
  confidence: number;
}

function normalizeExpenseResult(raw: ExpenseAnalysisResult): NormalizedReceipt {
  const summaryFields = raw.ExpenseDocuments?.[0]?.SummaryFields ?? [];
  const lineItemGroups = raw.ExpenseDocuments?.[0]?.LineItemGroups ?? [];
  const warnings: string[] = [];

  // Extract summary fields by Type
  const merchantName = extractField(summaryFields, 'VENDOR_NAME');
  const merchantAddr = extractField(summaryFields, 'VENDOR_ADDRESS');
  const date = extractField(summaryFields, 'INVOICE_RECEIPT_DATE');
  const subtotal = extractNumericField(summaryFields, 'SUBTOTAL');
  const tax = extractNumericField(summaryFields, 'TAX');
  const tip = extractNumericField(summaryFields, 'GRATUITY');
  const total = extractNumericField(summaryFields, 'TOTAL');

  // Flag low-confidence fields
  for (const field of summaryFields) {
    if (field.ValueDetection?.Confidence && field.ValueDetection.Confidence < 80) {
      warnings.push(`Low confidence (${field.ValueDetection.Confidence.toFixed(0)}%) on ${field.Type?.Text}`);
    }
  }

  // Normalize line items
  const lineItems = lineItemGroups.flatMap(group =>
    (group.LineItems ?? []).map(item => normalizeLineItem(item, warnings))
  );

  // Calculate average confidence
  const allConfidences = [
    ...summaryFields.map(f => f.ValueDetection?.Confidence ?? 0),
    ...lineItems.map(li => li.confidence),
  ];
  const avgConfidence = allConfidences.length > 0
    ? allConfidences.reduce((a, b) => a + b, 0) / allConfidences.length / 100
    : 0;

  return {
    merchantName: merchantName?.value ?? null,
    merchantAddress: merchantAddr?.value ?? null,
    transactionDate: date ? parseReceiptDate(date.value) : null,
    currency: detectCurrency(summaryFields) ?? 'USD',
    subtotal: subtotal?.value ?? null,
    taxTotal: tax?.value ?? null,
    tipAmount: tip?.value ?? null,
    totalAmount: total?.value ?? null,
    confidence: Math.round(avgConfidence * 100) / 100,
    lineItems,
    rawResponse: raw,
    warnings,
  };
}
```

### Handling Low-Confidence / Partial Extraction

| Scenario | Handling |
|---|---|
| Average confidence < 70% | Receipt flagged as `needs_review`. Frontend can show a warning banner and allow manual editing later. |
| Missing merchant name | Default to `"Unknown merchant"`. Field is nullable in DB. |
| Missing line items (Textract found nothing) | Receipt saved with empty items array. `warnings` includes `"No line items detected"`. UI can show manual-entry option. |
| Missing total but line items exist | Calculate total from sum of line item prices. Add warning. |
| Individual line item confidence < 60% | Item flagged in `warnings` array. |

### Storage: Raw vs Normalized

**Both are stored:**
- `receipts.raw_textract_response` — JSONB column with the full Textract output. Enables reprocessing with improved normalization logic without re-calling Textract ($$$).
- `receipts` + `receipt_line_items` — Normalized, queryable, app-ready data.

---

## 6. PROGRESS / LOADING SCREEN STRATEGY

### Design Philosophy

The progress indicator must be **honest but smooth**. Pure technical progress is too jerky (0% for a long time, then 100% suddenly). Pure fake timers are dishonest. The solution is a **stage-based progress model with smooth interpolation**.

### Backend Stages & Mapped Progress

| Stage | Backend Status | Progress Range | Description |
|---|---|---|---|
| `created` | `pending_upload` | 0–5% | Scan job created, presigned URL generated |
| `uploading` | `uploaded` | 5–20% | Image uploaded to S3 (reported by client) |
| `processing` | `processing` | 20–70% | Textract is analyzing the receipt |
| `normalizing` | `normalizing` | 70–90% | Backend is normalizing Textract output |
| `completed` | `completed` | 100% | Receipt ready |
| `failed` | `failed` | N/A | Error occurred |

### How Progress Percentages Work

The `processing` stage (20–70%) is the long one — Textract takes 5–30 seconds. Since Textract doesn't report intermediate progress, the backend **simulates sub-progress within this stage using time-based interpolation**.

```typescript
// progress.service.ts

class ProgressManager {
  private connections = new Map<string, FastifyReply>();
  private intervals = new Map<string, NodeJS.Timeout>();

  subscribe(scanId: string, reply: FastifyReply) {
    this.connections.set(scanId, reply);

    // Send current state immediately
    const currentState = await this.getCurrentState(scanId);
    this.emit(scanId, currentState);

    // If in "processing" stage, start time-based interpolation
    if (currentState.stage === 'processing') {
      this.startInterpolation(scanId, currentState.progress);
    }
  }

  private startInterpolation(scanId: string, startProgress: number) {
    let progress = startProgress;
    const interval = setInterval(() => {
      // Asymptotic approach: fast at first, slows toward 70%
      const remaining = 70 - progress;
      progress += remaining * 0.08; // ~8% of remaining distance per tick

      if (progress >= 69) {
        progress = 69; // Never hits 70 until Textract actually completes
        clearInterval(interval);
      }

      this.emit(scanId, {
        stage: 'processing',
        progress: Math.round(progress),
        message: 'Extracting line items...',
      });
    }, 1000); // tick every 1 second

    this.intervals.set(scanId, interval);
  }

  // Called by SQS consumer when Textract completes
  async onTextractComplete(scanId: string, receiptId: string) {
    this.clearInterval(scanId);

    // Normalizing stage
    this.emit(scanId, {
      stage: 'normalizing',
      progress: 80,
      message: 'Calculating totals...',
    });

    // After normalization is done (called again by service)
    // ...
  }

  async onNormalizationComplete(scanId: string, receiptId: string) {
    this.emit(scanId, {
      stage: 'completed',
      progress: 100,
      receiptId,
    });

    // Clean up connection after a brief delay
    setTimeout(() => this.cleanup(scanId), 2000);
  }

  async onFailure(scanId: string, error: string) {
    this.clearInterval(scanId);
    this.emit(scanId, {
      stage: 'failed',
      progress: -1,
      message: error,
    });
    setTimeout(() => this.cleanup(scanId), 2000);
  }

  private emit(scanId: string, data: ProgressEvent) {
    const reply = this.connections.get(scanId);
    if (reply) {
      reply.raw.write(`data: ${JSON.stringify(data)}\n\n`);
    }
  }
}
```

### Frontend Integration (React Native)

```typescript
// useScanProgress.ts (custom hook for the mobile app)

import { useEffect, useRef, useCallback } from 'react';
import { useAppDispatch } from '../app/store';
import { setProgress, setStatus } from '../features/scan/scanSlice';

interface ProgressEvent {
  stage: string;
  progress: number;
  message?: string;
  receiptId?: string;
}

export function useScanProgress(scanId: string | null) {
  const dispatch = useAppDispatch();
  const eventSourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    if (!scanId) return;

    const token = getAuthToken(); // from Supabase auth
    const url = `${API_BASE}/scans/${scanId}/progress?token=${token}`;

    const es = new EventSource(url);
    eventSourceRef.current = es;

    es.onmessage = (event) => {
      const data: ProgressEvent = JSON.parse(event.data);

      dispatch(setProgress(data.progress));

      if (data.stage === 'completed') {
        dispatch(setStatus('complete'));
        es.close();
      } else if (data.stage === 'failed') {
        dispatch(setStatus('error'));
        es.close();
      }
    };

    es.onerror = () => {
      // SSE will auto-reconnect. If persistent failure:
      dispatch(setStatus('error'));
      es.close();
    };

    return () => {
      es.close();
      eventSourceRef.current = null;
    };
  }, [scanId, dispatch]);
}
```

### Edge Cases

| Scenario | Behavior |
|---|---|
| **Textract responds in <3s** | Progress jumps from ~25% → 80% → 100% quickly. The interpolation only ran a few ticks. Feels snappy, which is good. |
| **Textract takes 30s** | Asymptotic interpolation keeps progress moving (20→35→45→52→57→60→62→64→65→66→67→68→69...) so the user sees motion. Textract completes → jumps to 80→100. |
| **Job fails** | SSE emits `{ stage: 'failed', message: 'Could not read receipt' }`. UI shows error state with retry button. |
| **Job stalls (>60s)** | Backend has a 60-second timeout. If Textract hasn't completed, the job is marked `timed_out`. SSE emits failure. User can retry. |
| **Client disconnects mid-SSE** | No impact. The job continues. When client reconnects (re-opens SSE), it receives the current state (which may already be `completed`). |
| **Client opens SSE after completion** | First SSE message is `{ stage: 'completed', progress: 100, receiptId }`. Instant resolution. |

---

## 7. DATABASE DESIGN

### Database Choice: Supabase PostgreSQL

**Why:**
- Supabase Auth is already the planned auth provider. Using Supabase PostgreSQL means auth and application data live in the same managed instance.
- No separate database to provision, connect, or pay for.
- PostgreSQL is the right fit: structured receipt data, relational line items, JSONB for raw Textract output, strong indexing.
- Supabase provides Row-Level Security (RLS) as an additional layer (backend still does its own auth checks, but RLS prevents leaks if there's a bug).

### Entity-Relationship Diagram

```mermaid
erDiagram
    scan_jobs {
        text id PK "ulid, e.g. scan_01HX..."
        uuid user_id FK "from Supabase auth.users"
        text status "pending_upload | uploaded | processing | normalizing | completed | failed | timed_out"
        text source_type "camera | gallery"
        text s3_key "receipt-images/{user_id}/{id}.jpg"
        text original_file_name
        text mime_type
        int file_size_bytes
        text textract_job_id "nullable, set when Textract starts"
        text error_message "nullable, set on failure"
        int retry_count "default 0"
        timestamptz created_at
        timestamptz updated_at
        timestamptz processed_at "nullable"
    }

    receipts {
        text id PK "ulid, e.g. rcpt_01HX..."
        text scan_job_id FK
        uuid user_id FK
        text merchant_name "nullable"
        text merchant_address "nullable"
        date transaction_date "nullable"
        text currency "USD, COP, etc."
        int subtotal "cents/centavos"
        int tax_total "cents"
        int tip_amount "cents"
        int total_amount "cents"
        float confidence "0.0 - 1.0"
        text status "completed | needs_review"
        jsonb raw_textract_response "full Textract output"
        text[] warnings "low-confidence fields, missing data"
        timestamptz created_at
        timestamptz deleted_at "nullable, soft delete"
    }

    receipt_line_items {
        text id PK "ulid"
        text receipt_id FK
        text description
        int quantity "default 1"
        int unit_price "cents"
        int total_price "cents"
        float confidence "0.0 - 1.0"
        int sort_order "preserve receipt order"
        timestamptz created_at
    }

    scan_jobs ||--o| receipts : "produces"
    receipts ||--o{ receipt_line_items : "contains"
```

### Entity Explanations

#### `scan_jobs`
Tracks the lifecycle of a single scan attempt. Exists from the moment the user taps "Scan" until Textract completes (or fails). Decoupled from `receipts` because a scan can fail without producing a receipt, and we want to track failure analytics.

**Key fields:**
- `s3_key` — Pointer to the uploaded image. The backend never stores the image itself.
- `textract_job_id` — Set after calling `startExpenseAnalysis`. Used to fetch results.
- `status` — State machine: `pending_upload → uploaded → processing → normalizing → completed` (or `failed`/`timed_out` at any point).
- `retry_count` — Tracks automatic retries to prevent infinite loops.

#### `receipts`
The normalized, app-usable output of a successful scan. This is what the frontend reads for bill display, claiming, and splitting.

**Key fields:**
- All monetary values stored as **integers in the smallest currency unit** (cents for USD, centavos for COP). Avoids floating-point errors.
- `raw_textract_response` — JSONB. Enables reprocessing with improved normalization without re-calling Textract. Compressed by PostgreSQL TOAST.
- `confidence` — Average confidence across all extracted fields. Used to flag `needs_review`.
- `deleted_at` — Soft delete. Users can "delete" a receipt from their history, but data is retained for audit/analytics.

#### `receipt_line_items`
Individual items extracted from the receipt. One-to-many from `receipts`.

**Key fields:**
- `sort_order` — Preserves the order items appeared on the physical receipt.
- `quantity`, `unit_price`, `total_price` — All integers (cents). If Textract doesn't detect quantity, default to 1 with `total_price = unit_price`.

### Indexes

```sql
-- scan_jobs
CREATE INDEX idx_scan_jobs_user_id ON scan_jobs(user_id);
CREATE INDEX idx_scan_jobs_status ON scan_jobs(status) WHERE status IN ('processing', 'pending_upload');
CREATE INDEX idx_scan_jobs_textract_job_id ON scan_jobs(textract_job_id) WHERE textract_job_id IS NOT NULL;

-- receipts
CREATE INDEX idx_receipts_user_id_created ON receipts(user_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX idx_receipts_scan_job_id ON receipts(scan_job_id);

-- receipt_line_items
CREATE INDEX idx_line_items_receipt_id ON receipt_line_items(receipt_id);
```

### Soft Delete vs Hard Delete

- **Receipts:** Soft delete (`deleted_at` timestamp). Users may want to recover, and we want analytics on scan history.
- **Scan jobs:** Never deleted. They are lightweight metadata and valuable for debugging and analytics.
- **Line items:** Cascade with receipt. If a receipt is soft-deleted, line items remain but are excluded by the same `deleted_at IS NULL` filter on the parent join.

### Row-Level Security (RLS)

```sql
-- Enable RLS
ALTER TABLE scan_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE receipt_line_items ENABLE ROW LEVEL SECURITY;

-- Policies: users can only access their own data
CREATE POLICY scan_jobs_user_policy ON scan_jobs
  USING (user_id = auth.uid());

CREATE POLICY receipts_user_policy ON receipts
  USING (user_id = auth.uid());

CREATE POLICY line_items_user_policy ON receipt_line_items
  USING (receipt_id IN (SELECT id FROM receipts WHERE user_id = auth.uid()));
```

---

## 8. DATA MODEL FOR RECEIPT HISTORY

### How History Works

The receipt history feature is a paginated list view backed by `GET /receipts`.

**Stored per receipt:**
- Merchant name, total, currency, date, item count — displayed in list view
- Status: `completed` or `needs_review` — enables future manual correction flow
- Confidence score — could show a quality indicator in UI
- Creation timestamp — for sorting
- Soft delete — "Delete" moves it out of view but retains data

**History query:**
```sql
SELECT
  r.id,
  r.merchant_name,
  r.total_amount,
  r.currency,
  r.transaction_date,
  r.status,
  r.confidence,
  r.created_at,
  COUNT(rli.id) AS item_count
FROM receipts r
LEFT JOIN receipt_line_items rli ON rli.receipt_id = r.id
WHERE r.user_id = $1
  AND r.deleted_at IS NULL
GROUP BY r.id
ORDER BY r.created_at DESC
LIMIT $2 OFFSET $3;
```

### Future Extensibility

| Future Feature | How the model supports it |
|---|---|
| **Manual correction** | `receipts.status = 'needs_review'` flags low-confidence scans. A `PATCH /receipts/:id` endpoint lets the user update merchant name, totals, or individual line items. |
| **Reprocessing** | `receipts.raw_textract_response` allows running improved normalization without re-calling Textract. |
| **Bill splitting** | The existing `BillItem` and `Participant` types in the mobile app map directly to `receipt_line_items`. A future `bill_splits` table can reference `receipt_id` and store participant claims. |
| **Analytics** | Confidence scores, currency, merchant names, and totals enable spend tracking, most-visited merchants, average bill size, etc. |

---

## 9. SECURITY DESIGN

### Authentication Flow

```
Mobile App                     Supabase Auth                Backend
    │                              │                           │
    │ 1. signIn(email, pass)       │                           │
    │ ────────────────────────────►│                           │
    │                              │                           │
    │ 2. JWT (access_token)        │                           │
    │ ◄────────────────────────────│                           │
    │                              │                           │
    │ 3. API call with             │                           │
    │    Authorization: Bearer JWT │                           │
    │ ─────────────────────────────────────────────────────────►│
    │                              │                           │
    │                              │    4. Verify JWT using    │
    │                              │       Supabase JWKS       │
    │                              │ ◄─────────────────────────│
    │                              │                           │
    │                              │    5. Valid: { sub: uuid }│
    │                              │ ─────────────────────────►│
    │                              │                           │
    │ 6. Response                  │                           │
    │ ◄─────────────────────────────────────────────────────────│
```

**Backend JWT verification:**
- Fastify auth plugin fetches Supabase's JWKS (JSON Web Key Set) from `https://<project>.supabase.co/auth/v1/.well-known/jwks.json`.
- JWTs are verified using `jose` library (not Supabase client SDK — keeps the backend independent).
- The `sub` claim (UUID) is the `user_id` used in all database queries.
- JWKS is cached with a 1-hour TTL.

### Authorization Rules

- Every API endpoint requires a valid JWT (except health check).
- All database queries filter by `user_id = auth_user.sub`. A user cannot access another user's scans or receipts.
- RLS on Supabase PostgreSQL provides defense-in-depth.
- The SSE progress endpoint accepts the JWT as a query parameter (`?token=...`) because `EventSource` doesn't support custom headers. The token is validated identically.

### Presigned Upload URLs

- Presigned PUT URLs are scoped to a specific S3 key: `receipt-images/{user_id}/{scan_id}.{ext}`.
- URLs expire in 5 minutes.
- Content-Type is enforced in the presigned URL conditions.
- Max file size (10 MB) is enforced via presigned URL conditions.
- The S3 bucket has no public access. Images are only accessible via presigned GET URLs generated by the backend (1-hour expiry).

### File Validation

| Check | Where | Rule |
|---|---|---|
| MIME type | Backend (on `POST /scans`) | Must be `image/jpeg`, `image/png`, or `image/heic` |
| File size | Backend + S3 presigned condition | Max 10 MB |
| File extension | Backend (regex on `fileName`) | Must match allowed extensions |
| Actual content type | S3 presigned URL `Content-Type` condition | Must match declared MIME |

### PII Considerations

- Receipt images may contain PII (names, card numbers, addresses).
- Images are stored in S3 with SSE-S3 encryption (server-side encryption at rest).
- The S3 bucket is not public. No direct URL access.
- `raw_textract_response` in PostgreSQL may contain PII extracted from receipts. Supabase encrypts data at rest.
- For GDPR/privacy compliance: the soft-delete + hard-delete flow allows users to request full data deletion. A future `DELETE /account` endpoint can purge all user data from S3 and PostgreSQL.

### Rate Limiting

- **API-level:** Fastify rate limiting plugin (`@fastify/rate-limit`): 60 requests/minute per authenticated user.
- **Scan creation:** Additional limit of 10 scans/hour per user (prevents Textract cost abuse).
- **File upload:** Presigned URL expiry (5 min) naturally limits upload window.

### Secrets Management

- **Local dev:** `.env` file (gitignored).
- **Production:** AWS Systems Manager Parameter Store (SecureString) for:
  - `SUPABASE_URL`, `SUPABASE_SERVICE_KEY`
  - `AWS_TEXTRACT_SNS_TOPIC_ARN`, `AWS_SQS_QUEUE_URL`
  - S3 bucket name
- ECS tasks use IAM Task Roles for AWS service access — no AWS credentials in env vars.

---

## 10. INFRASTRUCTURE / DEVOPS PLAN

### IaC Tool: AWS CDK (TypeScript)

**Why CDK over alternatives:**
- **vs Terraform:** CDK uses TypeScript — same language as the backend. No HCL context switching. Better IDE support for composing AWS constructs.
- **vs Pulumi:** CDK has stronger AWS-native constructs and more mature L2/L3 patterns.
- **vs SAM/Serverless Framework:** Not applicable since we're using ECS Fargate, not Lambda.

### Architecture Components

```
┌─────────────────────────────────────────────────────────┐
│                     AWS Account                          │
│                                                          │
│  ┌──────────────────────────────────────────────────┐   │
│  │  VPC (10.0.0.0/16)                               │   │
│  │                                                    │   │
│  │  ┌────────────┐  ┌────────────┐                   │   │
│  │  │ Public      │  │ Public      │                   │   │
│  │  │ Subnet A    │  │ Subnet B    │                   │   │
│  │  │ (ALB)       │  │ (ALB)       │                   │   │
│  │  └──────┬──────┘  └──────┬──────┘                   │   │
│  │         │                │                           │   │
│  │  ┌──────▼──────────────────▼──────┐                  │   │
│  │  │  Application Load Balancer     │                  │   │
│  │  │  (HTTPS termination)           │                  │   │
│  │  └──────────────┬─────────────────┘                  │   │
│  │                 │                                     │   │
│  │  ┌──────────────▼──────────────────┐                  │   │
│  │  │  ECS Fargate Service            │                  │   │
│  │  │  (splitasy-api)                 │                  │   │
│  │  │  - Min: 1, Max: 4 tasks        │                  │   │
│  │  │  - 0.5 vCPU, 1GB RAM           │                  │   │
│  │  │  - Auto-scale on CPU > 70%     │                  │   │
│  │  └──────────────┬─────────────────┘                  │   │
│  │                 │                                     │   │
│  │  ┌──────────────▼──┐  ┌───────────────────────┐      │   │
│  │  │  Private         │  │  S3 Bucket             │      │   │
│  │  │  Subnet (NAT)    │  │  splitasy-receipts-    │      │   │
│  │  │                  │  │  {env}                  │      │   │
│  │  └──────────────────┘  └───────────────────────┘      │   │
│  │                                                       │   │
│  │  ┌───────────────┐  ┌─────────────┐                   │   │
│  │  │  SNS Topic    │  │  SQS Queue  │                   │   │
│  │  │  textract-done│──│  textract-  │                   │   │
│  │  │               │  │  results    │                   │   │
│  │  └───────────────┘  └──────┬──────┘                   │   │
│  │                            │                           │   │
│  │                    ┌───────▼────────┐                  │   │
│  │                    │  SQS DLQ       │                  │   │
│  │                    │  textract-dlq  │                  │   │
│  │                    └────────────────┘                  │   │
│  │                                                       │   │
│  └──────────────────────────────────────────────────────┘   │
│                                                              │
│  External: Supabase (Auth + PostgreSQL)                      │
│                                                              │
└──────────────────────────────────────────────────────────────┘
```

### CDK Stack Breakdown

**Stack 1: `NetworkStack`**
- VPC with 2 AZs, public + private subnets, NAT gateway
- ALB with HTTPS listener (ACM certificate)
- Security groups

**Stack 2: `StorageStack`**
- S3 bucket with:
  - SSE-S3 encryption
  - Block all public access
  - Lifecycle rule: move to IA after 90 days, delete after 365 days
  - CORS configuration for presigned PUT uploads from mobile

**Stack 3: `QueueStack`**
- SNS topic for Textract notifications
- SQS queue subscribed to SNS topic
- SQS dead-letter queue (max 3 receives)
- IAM role for Textract → SNS publish

**Stack 4: `ComputeStack`**
- ECR repository for Docker image
- ECS Cluster (Fargate)
- ECS Task Definition:
  - 0.5 vCPU, 1 GB RAM (sufficient for Node.js API server)
  - IAM Task Role with permissions for: S3, Textract, SQS, SNS, SSM Parameter Store
  - Log driver: `awslogs` → CloudWatch Logs
- ECS Service:
  - Desired count: 1 (scales to 4)
  - ALB target group with health check on `/health`
  - Auto-scaling: scale out at CPU > 70%, scale in at CPU < 30%
- SSE requires **sticky sessions** on the ALB target group (cookie-based) so the client stays connected to the same task

**Stack 5: `MonitoringStack`**
- CloudWatch log group with 30-day retention
- CloudWatch alarms:
  - ECS CPU > 80% sustained 5 min
  - SQS DLQ messages > 0
  - ALB 5xx rate > 5%
  - ECS task count = 0 (service down)
- SNS alerting topic → email or Slack webhook

### Environment Separation

```
infra/
├── bin/app.ts          # Instantiates stacks per environment
├── lib/
│   └── ...stacks
└── cdk.json

# Deploy commands:
cdk deploy --context env=dev --all
cdk deploy --context env=staging --all
cdk deploy --context env=prod --all
```

Each environment gets its own:
- S3 bucket (`splitasy-receipts-dev`, `-staging`, `-prod`)
- ECS service
- SQS queue
- SSM parameters

**Dev and staging** share a single NAT gateway (cost saving). **Prod** gets redundant NAT gateways across AZs.

### CI/CD

**Recommended: GitHub Actions**

```yaml
# .github/workflows/deploy.yml
name: Deploy Backend
on:
  push:
    branches: [main]
    paths: ['backend/**']

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: cd backend && npm ci && npm test

  deploy:
    needs: test
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: ${{ secrets.AWS_DEPLOY_ROLE_ARN }}
          aws-region: us-east-1
      - uses: aws-actions/amazon-ecr-login@v2
      - run: |
          docker build -t $ECR_REPO:$GITHUB_SHA backend/
          docker push $ECR_REPO:$GITHUB_SHA
      - run: |
          cd backend/infra
          npx cdk deploy ComputeStack \
            --context env=prod \
            --context imageTag=$GITHUB_SHA \
            --require-approval never
```

### Dockerfile

```dockerfile
FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm ci --production=false
COPY . .
RUN npm run build

FROM node:22-alpine
WORKDIR /app
RUN addgroup -g 1001 -S nodejs && adduser -S nodejs -u 1001
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./
USER nodejs
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://localhost:3000/health || exit 1
CMD ["node", "dist/server.js"]
```

### Cost Estimate (Monthly, MVP traffic)

| Service | Estimated Cost |
|---|---|
| ECS Fargate (1 task, 0.5 vCPU, 1GB) | ~$15 |
| ALB | ~$18 |
| NAT Gateway | ~$32 |
| S3 (10 GB images) | ~$0.25 |
| Textract (1,000 pages/month) | ~$10 |
| SQS/SNS | ~$0 (free tier) |
| CloudWatch Logs (5 GB) | ~$2.50 |
| Supabase (Free tier) | $0 |
| **Total** | **~$78/month** |

> NAT Gateway is the biggest cost. For a cost-sensitive MVP, consider using VPC endpoints for S3/SQS/Textract instead of NAT — this eliminates the NAT Gateway entirely and reduces cost to ~$46/month.

---

## 11. STEP-BY-STEP IMPLEMENTATION PLAN

### Phase 1: Foundation (Days 1–2)

**What to build:**
- Initialize backend project: `npm init`, Fastify, TypeScript, Pino logger
- Set up `docker-compose.yml` with LocalStack (S3, SQS, SNS) + PostgreSQL for local dev
- Implement health check endpoint
- Implement JWT auth middleware (verify Supabase JWTs via JWKS)
- Set up database migrations (using `node-pg-migrate` or `dbmate`)
- Run migrations for `scan_jobs`, `receipts`, `receipt_line_items`
- Initialize CDK project with `NetworkStack` and `StorageStack`

**Why first:** Everything depends on auth, database, and storage. No feature work without this foundation.

**Risks:** Supabase JWKS endpoint must be accessible. Test JWT verification with a real Supabase project token early.

### Phase 2: Upload Pipeline (Days 3–4)

**What to build:**
- `POST /scans` endpoint: creates scan job, generates presigned S3 PUT URL
- S3 service: presigned URL generation with conditions (size, type)
- `POST /scans/:id/process` endpoint: verifies upload, updates status
- File validation logic
- Rate limiting setup

**Why this order:** Upload is the entry point. Backend can accept images before Textract is wired.

**Risks:** Presigned URL CORS configuration must allow mobile app origin (or `*` for mobile). Test with actual React Native `fetch` PUT early.

### Phase 3: Textract Integration (Days 5–7)

**What to build:**
- Textract service: `startExpenseAnalysis` with SNS notification channel
- SQS consumer: long-poll loop that picks up Textract completion messages
- `textract.normalizer.ts`: full normalization of `ExpenseDocuments` → `NormalizedReceipt`
- Insert normalized receipt + line items into database
- CDK `QueueStack` (SNS topic, SQS queue, DLQ, IAM roles)
- Unit tests for normalizer with sample Textract responses

**Why this order:** This is the core value. Upload pipeline is the prerequisite.

**Risks:** Textract's output structure varies by receipt format. Collect 10+ real receipt photos to test normalization against diverse layouts.

### Phase 4: Progress Tracking (Days 7–8)

**What to build:**
- `ProgressManager` class (SSE connection manager)
- `GET /scans/:id/progress` SSE endpoint
- Integrate progress emissions into scan lifecycle (upload confirmed → processing → normalizing → completed)
- Time-based interpolation during Textract processing
- Timeout handling (60s max)

**Why this order:** Progress depends on the scan lifecycle being fully implemented.

**Risks:** SSE through ALB requires sticky sessions and proper keep-alive. Test with real network conditions (mobile data, Wi-Fi switching).

### Phase 5: History & Retrieval (Days 9–10)

**What to build:**
- `GET /receipts` endpoint with pagination
- `GET /receipts/:id` endpoint with line items
- `DELETE /receipts/:id` soft delete
- Presigned GET URL generation for receipt images
- History query optimization (indexes)

**Why this order:** History depends on receipts existing in the database.

**Risks:** Low. Standard CRUD.

### Phase 6: Mobile Integration (Days 10–12)

**What to build (guidance for mobile team):**
- Install `react-native-image-picker` (camera + gallery)
- API client service (`src/services/api.ts`) with Supabase auth token injection
- `useScanProgress` hook (SSE subscription)
- Update `ProcessingReceiptScreen` to use real progress from SSE
- Update `scanSlice` with async thunks for scan creation and processing
- Wire `ClaimItemsScreen` to receive real receipt data
- Wire `HomeDashboardScreen` to show real receipt history

**Why this order:** Backend must be deployed and stable before mobile integration.

**Risks:** `EventSource` polyfill may be needed for React Native (use `react-native-sse` or `event-source-polyfill`).

### Phase 7: Production Hardening (Days 13–15)

**What to build:**
- CDK `ComputeStack` and `MonitoringStack`
- GitHub Actions CI/CD pipeline
- SSM Parameter Store for all secrets
- CloudWatch alarms and dashboards
- Error tracking integration (Sentry)
- Load testing with k6 (target: 50 concurrent scans)
- Security review: verify RLS policies, presigned URL expiry, rate limits
- Document runbook for common operational tasks

**Why last:** Hardening after feature completeness. Don't optimize prematurely.

**Risks:** ALB + Fargate networking requires testing. SSE through ALB idle timeout must be set to at least 120s.

---

## 12. README.md

```markdown
# SplitEasy Backend

Backend API for the SplitEasy bill-splitting mobile app. Handles receipt image upload,
OCR extraction via AWS Textract, and receipt history persistence.

## Architecture

```
Mobile App → ALB → Fastify (ECS Fargate) → S3 (images)
                                          → Textract (OCR)
                                          → SQS (job completion)
                                          → Supabase PostgreSQL (data)
```

The backend is a stateless Node.js API that orchestrates receipt scanning:
1. Mobile uploads images directly to S3 via presigned URLs
2. Backend triggers async Textract AnalyzeExpense
3. Textract notifies via SNS → SQS on completion
4. Backend normalizes results and persists to PostgreSQL
5. Mobile receives real-time progress via Server-Sent Events

## Tech Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 22 |
| Framework | Fastify 5 |
| Language | TypeScript 5.8 |
| Database | PostgreSQL 15 (Supabase) |
| Object Storage | Amazon S3 |
| OCR | Amazon Textract (AnalyzeExpense) |
| Queue | Amazon SQS + SNS |
| Compute | AWS ECS Fargate |
| IaC | AWS CDK (TypeScript) |
| Auth | Supabase Auth (JWT/JWKS) |

## Services

- **Fastify API** — REST endpoints + SSE for progress
- **SQS Consumer** — Long-polls for Textract job completion
- **S3** — Receipt image storage with lifecycle policies
- **Textract** — Async receipt/invoice OCR
- **Supabase** — Auth (JWT issuance) + PostgreSQL (application data)

## Local Development

### Prerequisites

- Node.js >= 22
- Docker + Docker Compose
- AWS CLI (for LocalStack)
- A Supabase project (free tier works)

### Setup

```bash
# Clone and install
cd backend
npm install

# Copy environment file
cp .env.example .env
# Edit .env with your Supabase project URL and keys

# Start local services (PostgreSQL + LocalStack)
docker-compose up -d

# Run database migrations
npm run migrate

# Start dev server with hot reload
npm run dev
```

### Docker Compose Services

| Service | Port | Purpose |
|---|---|---|
| PostgreSQL | 5432 | Local database |
| LocalStack | 4566 | S3, SQS, SNS emulation |

## Environment Variables

```bash
# Server
PORT=3000
NODE_ENV=development
LOG_LEVEL=debug

# Supabase
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_ANON_KEY=eyJ...
SUPABASE_SERVICE_ROLE_KEY=eyJ...
SUPABASE_JWT_SECRET=your-jwt-secret

# AWS
AWS_REGION=us-east-1
AWS_S3_BUCKET=splitasy-receipts-dev
AWS_SQS_QUEUE_URL=https://sqs.us-east-1.amazonaws.com/...
AWS_TEXTRACT_SNS_TOPIC_ARN=arn:aws:sns:...
AWS_TEXTRACT_SNS_ROLE_ARN=arn:aws:iam::...:role/TextractSNSRole

# Local development (LocalStack)
AWS_ENDPOINT_URL=http://localhost:4566
AWS_ACCESS_KEY_ID=test
AWS_SECRET_ACCESS_KEY=test
```

## Authentication

The backend does not manage users or sessions. Authentication is delegated to Supabase Auth.

1. Mobile app authenticates with Supabase Auth (email/password, OAuth, etc.)
2. Supabase issues a JWT (access token)
3. Mobile sends JWT in `Authorization: Bearer <token>` header on every API request
4. Backend verifies JWT using Supabase's JWKS endpoint
5. The JWT `sub` claim (UUID) identifies the user for all database queries

For SSE endpoints, the JWT is passed as a query parameter (`?token=<jwt>`) since
EventSource does not support custom headers.

## Upload Flow

1. `POST /scans` — Client declares file metadata, receives a presigned S3 PUT URL
2. Client uploads image directly to S3 using the presigned URL (no backend bandwidth)
3. `POST /scans/:id/process` — Client signals upload complete, backend triggers Textract
4. Textract processes asynchronously, notifies via SNS → SQS
5. Backend SQS consumer picks up result, normalizes, and persists

## Textract Processing

- Uses `AnalyzeExpense` API (async mode) — purpose-built for receipts and invoices
- Extracts: merchant name, address, date, line items (description, qty, price), subtotal,
  tax, tip, total
- Each field includes a confidence score (0–100%)
- Receipts with average confidence < 70% are flagged as `needs_review`
- Raw Textract response is stored in JSONB for future reprocessing

## Progress Updates

The `GET /scans/:id/progress` endpoint streams Server-Sent Events:

| Stage | Progress | Description |
|---|---|---|
| `created` | 0–5% | Scan job created |
| `uploading` | 5–20% | Image uploaded to S3 |
| `processing` | 20–70% | Textract analyzing (interpolated) |
| `normalizing` | 70–90% | Normalizing extraction results |
| `completed` | 100% | Receipt ready |
| `failed` | — | Error occurred |

During the `processing` stage, progress is interpolated using an asymptotic curve to
provide smooth visual feedback while Textract works.

## Database Schema

### Tables

- **scan_jobs** — Tracks scan lifecycle (pending → processing → completed/failed)
- **receipts** — Normalized receipt data (merchant, totals, confidence)
- **receipt_line_items** — Individual items extracted from receipt

### Key Design Decisions

- All monetary values stored as integers (cents/centavos) to avoid floating-point errors
- Receipts use soft delete (`deleted_at`) for history preservation
- Raw Textract response stored in JSONB for reprocessing capability
- ULIDs used as primary keys (sortable, URL-safe)

## Deployment

### Infrastructure

All infrastructure is defined in AWS CDK (TypeScript) under `infra/`.

```bash
cd infra
npm install
npx cdk bootstrap   # First time only
npx cdk deploy --context env=prod --all
```

### CI/CD

GitHub Actions pipeline:
1. Run tests on every push to `main`
2. Build Docker image and push to ECR
3. Deploy updated ECS task definition via CDK

### Manual Steps (One-Time)

1. Create Supabase project and note URL + keys
2. Run database migrations against Supabase PostgreSQL
3. Configure custom domain + ACM certificate for ALB
4. Set SSM parameters for secrets

## Operational Considerations

- **Scaling:** ECS auto-scales 1–4 tasks based on CPU utilization
- **Monitoring:** CloudWatch dashboards for API latency, error rates, Textract duration
- **Alerting:** CloudWatch alarms on 5xx rate, DLQ depth, service health
- **Costs:** ~$78/month at MVP scale (see architecture doc for breakdown)
- **Logs:** Structured JSON logs (Pino) → CloudWatch Logs, 30-day retention

## Future Improvements

- [ ] Manual receipt correction UI (edit extracted fields)
- [ ] Bill splitting persistence (assign line items to participants, store in DB)
- [ ] Receipt reprocessing with improved normalization
- [ ] Multi-page receipt support
- [ ] Export receipts (PDF, CSV)
- [ ] Spend analytics and insights
- [ ] Push notifications for scan completion (when app is backgrounded)
- [ ] WebSocket upgrade for bidirectional communication (if needed)
- [ ] Lambda@Edge for image optimization before Textract
```

---

## 13. FINAL RECOMMENDATION

### Recommended Architecture (Summary)

A **Fastify API on ECS Fargate** with **presigned S3 uploads**, **async Textract AnalyzeExpense** via **SNS→SQS**, **SSE for real-time progress**, and **Supabase PostgreSQL** for persistence. This architecture cleanly separates concerns (the backend never touches image bytes, Textract runs asynchronously without blocking API threads, and progress is streamed honestly via SSE), is deployable end-to-end via CDK, and costs under $80/month at MVP scale while scaling to thousands of daily scans without architectural changes.

### Why This Over Alternatives

- **vs Lambda-based:** Lambda cold starts break SSE connections. API Gateway WebSocket is more complex to set up than SSE on Fargate. Lambda is cheaper at zero traffic but more expensive at sustained load, and the DevX for local development is worse.
- **vs Polling for progress:** SSE delivers sub-second updates with one persistent connection. Polling every 1s would generate 20–30 unnecessary requests per scan and still feel less responsive.
- **vs Backend-proxied uploads:** Routing 5–10 MB images through the API server doubles bandwidth costs and creates a bottleneck. Presigned URLs let S3 handle the heavy lifting.
- **vs Sync Textract:** Sync has a 10-second hard timeout and 5 MB file limit. Real high-res receipt photos exceed both regularly.
- **vs Separate PostgreSQL (RDS):** Adding RDS would cost ~$15/month minimum and require managing another service. Supabase PostgreSQL is already there for auth — use it.

### Assumptions

1. Supabase Auth is the chosen auth provider and will be set up before backend development begins.
2. The mobile app will use Supabase's React Native SDK for auth and pass JWTs to the backend.
3. Receipts are single-page (multi-page support can be added later — Textract async supports it natively).
4. The mobile app can use `EventSource` (via polyfill if needed) for SSE.
5. The app targets US and Colombia markets initially (USD and COP currency support).
6. The team has AWS account access and can configure IAM roles for CDK deployment.

### Open Questions / Risks to Validate

1. **React Native SSE support:** Test `react-native-sse` or `event-source-polyfill` early. If SSE proves unreliable on mobile networks, fall back to short polling (every 2s) — the backend can support both.
2. **Textract accuracy on Colombian receipts:** Textract is optimized for US receipts. Colombian receipts (Spanish, different formats) may have lower confidence. Collect 10+ sample receipts and test before committing to Textract exclusively. AWS has improved multilingual support, but validate.
3. **Supabase PostgreSQL connection limits:** Free tier allows 60 connections. If the backend runs multiple Fargate tasks, connection pooling (via Supabase's built-in PgBouncer on port 6543) is required.
4. **HEIC support:** iPhones shoot HEIC by default. Textract supports JPEG and PNG. The mobile app should convert HEIC → JPEG before upload, or add a Lambda function on S3 upload trigger for server-side conversion.
5. **NAT Gateway cost:** At $32/month, it's the largest line item for MVP. Evaluate VPC endpoints for S3/SQS/Textract as a cost optimization before launch.

The document is written to `/Users/iduart/projects/split-easy-2/SCAN_BILL_ARCHITECTURE.md`. This is a complete, implementation-ready technical plan covering all 13 deliverables. The key architectural decisions are:

- **Presigned S3 uploads** (backend never touches image bytes)
- **Async Textract** via SNS→SQS (no blocking, no polling Textract)
- **SSE with asymptotic interpolation** for honest, smooth progress
- **Supabase PostgreSQL** shared with auth (no extra DB to manage)
- **Fastify on ECS Fargate** (persistent connections for SSE, simple scaling)
- **AWS CDK** for fully code-defined infrastructure
- **~$78/month** at MVP scale