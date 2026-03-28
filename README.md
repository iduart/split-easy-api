# SplitEasy Backend

Backend API for the SplitEasy bill-splitting mobile app. Handles receipt image upload, OCR extraction via AWS Textract, real-time processing progress, and receipt history persistence.

---

## Table of Contents

- [Architecture Overview](#architecture-overview)
- [Tech Stack](#tech-stack)
- [Project Structure](#project-structure)
- [Prerequisites](#prerequisites)
- [Local Development Setup](#local-development-setup)
  - [1. Install Dependencies](#1-install-dependencies)
  - [2. Start Infrastructure Services](#2-start-infrastructure-services)
  - [3. Configure Environment Variables](#3-configure-environment-variables)
  - [4. Run Database Migrations](#4-run-database-migrations)
  - [5. Start the Development Server](#5-start-the-development-server)
  - [6. Verify Everything Is Running](#6-verify-everything-is-running)
- [Local Services Reference](#local-services-reference)
- [Working with the Local Environment](#working-with-the-local-environment)
  - [Inspecting LocalStack Resources](#inspecting-localstack-resources)
  - [Simulating a Textract Completion Locally](#simulating-a-textract-completion-locally)
  - [Database Access](#database-access)
  - [Resetting Local State](#resetting-local-state)
- [Running Tests](#running-tests)
- [API Endpoints](#api-endpoints)
- [Authentication](#authentication)
- [How the Upload Flow Works](#how-the-upload-flow-works)
- [How Textract Processing Works](#how-textract-processing-works)
- [How Progress Updates Work](#how-progress-updates-work)
- [Database Schema](#database-schema)
- [Production Deployment](#production-deployment)
  - [AWS Account Prerequisites](#aws-account-prerequisites)
  - [1. Store Secrets in SSM Parameter Store](#1-store-secrets-in-ssm-parameter-store)
  - [2. Bootstrap CDK](#2-bootstrap-cdk)
  - [3. Deploy Infrastructure](#3-deploy-infrastructure)
  - [4. Build and Push the Docker Image](#4-build-and-push-the-docker-image)
  - [5. Run Database Migrations Against Supabase](#5-run-database-migrations-against-supabase)
  - [6. Deploy the Application](#6-deploy-the-application)
  - [7. Verify the Deployment](#7-verify-the-deployment)
- [CI/CD Pipeline](#cicd-pipeline)
  - [How It Works](#how-it-works)
  - [Setting Up GitHub Actions](#setting-up-github-actions)
- [Infrastructure Stacks](#infrastructure-stacks)
- [Environment Separation](#environment-separation)
- [Monitoring and Alerting](#monitoring-and-alerting)
- [Operational Runbook](#operational-runbook)
- [Cost Estimates](#cost-estimates)

---

## Architecture Overview

```
Mobile App → ALB → Fastify (ECS Fargate) → S3 (images)
                                          → Textract (OCR)
                                          → SNS → SQS (job completion)
                                          → Supabase PostgreSQL (data)
                                          → SSE (progress to mobile)
```

1. The mobile app authenticates via Supabase Auth and receives a JWT.
2. The app requests a presigned S3 URL from the backend and uploads the receipt image directly to S3.
3. The app tells the backend to start processing. The backend calls Textract's async `AnalyzeExpense` API.
4. Textract processes the image and publishes a notification to SNS, which fans out to SQS.
5. The backend's SQS consumer picks up the result, normalizes it, and persists the receipt + line items to PostgreSQL.
6. Throughout the process, the mobile app receives real-time progress via Server-Sent Events (SSE).

---

## Tech Stack

| Layer            | Technology                                     |
|------------------|-------------------------------------------------|
| Runtime          | Node.js 22                                      |
| Framework        | Fastify 5                                       |
| Language         | TypeScript 5.8                                  |
| Database         | PostgreSQL 16 (Supabase in prod, Docker locally) |
| Object Storage   | Amazon S3                                       |
| OCR              | Amazon Textract (`AnalyzeExpense`)              |
| Message Queue    | Amazon SQS + SNS                                |
| Compute (prod)   | AWS ECS Fargate behind ALB                      |
| IaC              | AWS CDK (TypeScript)                            |
| Auth             | Supabase Auth (JWT / JWKS)                      |
| Local AWS        | LocalStack (S3, SQS, SNS emulation)            |
| Testing          | Vitest                                          |
| Config Validation| Zod                                             |

---

## Project Structure

```
SplitEasyBackend/
├── src/
│   ├── server.ts                    # Fastify app entry point
│   ├── config.ts                    # Zod-validated env config
│   ├── plugins/
│   │   ├── auth.ts                  # JWT verification via Supabase JWKS
│   │   └── db.ts                    # PostgreSQL connection pool
│   ├── modules/
│   │   ├── scans/                   # POST /scans, POST /scans/:id/process
│   │   ├── receipts/                # GET/DELETE /receipts
│   │   └── progress/                # GET /scans/:id/progress (SSE)
│   ├── services/
│   │   ├── s3.service.ts            # Presigned URL generation
│   │   ├── textract.service.ts      # Textract start/get calls
│   │   ├── textract.normalizer.ts   # Raw Textract → structured receipt
│   │   ├── sqs.consumer.ts          # Long-polls SQS for Textract results
│   │   └── progress.service.ts      # SSE connection manager
│   ├── db/
│   │   ├── migrations/              # SQL migration files
│   │   └── queries.ts               # Typed query helpers
│   └── utils/
│       ├── errors.ts                # AppError class hierarchy
│       └── logger.ts                # Pino logger factory
├── test/                            # Vitest test files
├── infra/                           # AWS CDK stacks
│   ├── bin/app.ts                   # CDK app entry point
│   └── lib/                         # 5 CDK stack definitions
├── scripts/
│   └── localstack-init.sh           # Creates local S3/SQS/SNS resources
├── Dockerfile                       # Multi-stage production build
├── docker-compose.yml               # Local PostgreSQL + LocalStack
├── .env.example                     # Template for environment variables
├── .github/workflows/deploy.yml     # CI/CD pipeline
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

---

## Prerequisites

Make sure you have the following installed on your machine before proceeding:

| Tool              | Version  | Installation                                                         |
|-------------------|----------|----------------------------------------------------------------------|
| **Node.js**       | >= 22    | [nodejs.org](https://nodejs.org/) or `nvm install 22`                |
| **npm**           | >= 10    | Comes with Node.js                                                   |
| **Docker**        | >= 24    | [docker.com/get-docker](https://docs.docker.com/get-docker/)        |
| **Docker Compose**| >= 2.20  | Included with Docker Desktop                                         |
| **AWS CLI**       | >= 2     | [docs.aws.amazon.com/cli](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) (needed for LocalStack interaction and prod deployment) |

Optional (only needed for production deployment):

| Tool              | Version  | Installation                                                         |
|-------------------|----------|----------------------------------------------------------------------|
| **AWS CDK CLI**   | >= 2.170 | `npm install -g aws-cdk`                                             |

---

## Local Development Setup

### 1. Install Dependencies

```bash
cd SplitEasyBackend
npm install
```

### 2. Start Infrastructure Services

This starts a local PostgreSQL database and LocalStack (which emulates S3, SQS, and SNS):

```bash
docker compose up -d
```

Wait about 10 seconds for the services to initialize. LocalStack will automatically run the init script at `scripts/localstack-init.sh`, which creates:

- S3 bucket: `splitasy-receipts-dev`
- SNS topic: `textract-done`
- SQS queue: `textract-results` (with a dead-letter queue `textract-dlq`, max 3 retries)
- SNS → SQS subscription

You can verify the services are healthy:

```bash
# Check containers are running
docker compose ps

# Expected output:
# NAME                          STATUS
# spliteasybackend-postgres-1   Up (healthy)
# spliteasybackend-localstack-1 Up
```

### 3. Configure Environment Variables

```bash
cp .env.example .env
```

The default `.env` values are pre-configured to work with the local Docker services. You only need to change two values:

```env
# These work as-is for local development:
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/splitasy
AWS_S3_ENDPOINT=http://localhost:4566
AWS_SQS_QUEUE_URL=http://localhost:4566/000000000000/textract-results
AWS_ACCESS_KEY_ID=test
AWS_SECRET_ACCESS_KEY=test

# ⚠️ You MUST set these, even for local dev, because the server validates them on startup.
# If you don't have a Supabase project yet, use placeholder values:
SUPABASE_URL=https://placeholder.supabase.co
SUPABASE_JWT_SECRET=your-super-secret-jwt-token-with-at-least-32-characters!!
```

> **Note:** With placeholder Supabase values, the server will start but JWT verification will reject real tokens. This is fine for testing the infrastructure locally. Once you create a Supabase project, replace these with real values.

**Full list of environment variables:**

| Variable                     | Required | Default        | Description                                                    |
|------------------------------|----------|----------------|----------------------------------------------------------------|
| `PORT`                       | No       | `3000`         | Server port                                                    |
| `NODE_ENV`                   | No       | `development`  | `development`, `staging`, or `production`                      |
| `LOG_LEVEL`                  | No       | `info`         | Pino log level (`debug`, `info`, `warn`, `error`)              |
| `DATABASE_URL`               | Yes      | —              | PostgreSQL connection string                                   |
| `SUPABASE_URL`               | Yes      | —              | Your Supabase project URL                                      |
| `SUPABASE_JWT_SECRET`        | Yes      | —              | Supabase JWT secret (Settings → API → JWT Secret)              |
| `AWS_REGION`                 | No       | `us-east-1`    | AWS region                                                     |
| `AWS_ACCESS_KEY_ID`          | No       | —              | AWS credentials (only for local; prod uses IAM Task Role)      |
| `AWS_SECRET_ACCESS_KEY`      | No       | —              | AWS credentials (only for local; prod uses IAM Task Role)      |
| `AWS_S3_BUCKET`              | Yes      | —              | S3 bucket name for receipt images                              |
| `AWS_S3_ENDPOINT`            | No       | —              | S3 endpoint override (set to `http://localhost:4566` for local) |
| `AWS_TEXTRACT_SNS_TOPIC_ARN` | Yes      | —              | SNS topic ARN for Textract notifications                       |
| `AWS_TEXTRACT_SNS_ROLE_ARN`  | Yes      | —              | IAM role ARN that Textract uses to publish to SNS              |
| `AWS_SQS_QUEUE_URL`          | Yes      | —              | SQS queue URL for Textract results                             |
| `MAX_FILE_SIZE_BYTES`        | No       | `10485760`     | Max upload size (default 10 MB)                                |
| `SCAN_RATE_LIMIT_PER_HOUR`   | No       | `10`           | Max scan jobs per user per hour                                |
| `SCAN_TIMEOUT_SECONDS`       | No       | `60`           | Timeout for Textract processing before marking as timed_out    |

### 4. Run Database Migrations

```bash
npm run migrate
```

This creates three tables in the local PostgreSQL: `scan_jobs`, `receipts`, and `receipt_line_items`.

You can verify:

```bash
docker compose exec postgres psql -U postgres -d splitasy -c "\dt"

# Expected output:
#              List of relations
#  Schema |        Name         | Type  |  Owner
# --------+---------------------+-------+----------
#  public | scan_jobs           | table | postgres
#  public | receipts            | table | postgres
#  public | receipt_line_items  | table | postgres
#  public | pgmigrations        | table | postgres
```

> **Note:** The RLS policies in the migration files reference `auth.uid()`, which is a Supabase-specific function. On the local PostgreSQL, these policies will cause errors. For local development, the backend enforces user isolation at the application layer (all queries filter by `user_id`), so RLS is not required locally. If you see errors about `auth.uid()` during migration, you can safely comment out the RLS lines in the migration files for local use.

### 5. Start the Development Server

```bash
npm run dev
```

This starts the server with hot-reload using `tsx watch`. The server will:
- Listen on `http://localhost:3000`
- Connect to the local PostgreSQL
- Point S3 requests at LocalStack (`http://localhost:4566`)
- Start the SQS consumer (long-polling the local queue)
- Log structured JSON to stdout via Pino

You should see output like:

```json
{"level":30,"time":1711627200000,"msg":"Database connected"}
{"level":30,"time":1711627200001,"msg":"Server listening on http://0.0.0.0:3000"}
{"level":30,"time":1711627200002,"msg":"SQS consumer started"}
```

### 6. Verify Everything Is Running

```bash
# Health check
curl http://localhost:3000/health
# → {"status":"ok","timestamp":"2026-03-28T..."}

# Verify S3 bucket exists in LocalStack
aws --endpoint-url=http://localhost:4566 s3 ls
# → 2026-03-28 ... splitasy-receipts-dev

# Verify SQS queue exists
aws --endpoint-url=http://localhost:4566 sqs list-queues
# → { "QueueUrls": ["http://...textract-results", "http://...textract-dlq"] }

# Verify SNS topic exists
aws --endpoint-url=http://localhost:4566 sns list-topics
# → { "Topics": [{ "TopicArn": "arn:aws:sns:us-east-1:000000000000:textract-done" }] }
```

---

## Local Services Reference

When `docker compose up -d` is running, these services are available:

| Service        | Host                    | Credentials                         | Purpose                            |
|----------------|-------------------------|--------------------------------------|------------------------------------|
| PostgreSQL     | `localhost:5432`        | User: `postgres`, Pass: `postgres`, DB: `splitasy` | Application database    |
| LocalStack S3  | `http://localhost:4566` | `AWS_ACCESS_KEY_ID=test`             | Receipt image storage              |
| LocalStack SQS | `http://localhost:4566` | `AWS_SECRET_ACCESS_KEY=test`         | Textract job completion queue      |
| LocalStack SNS | `http://localhost:4566` |                                      | Textract notification fanout       |

---

## Working with the Local Environment

### Inspecting LocalStack Resources

```bash
# List objects in the S3 bucket
aws --endpoint-url=http://localhost:4566 s3 ls s3://splitasy-receipts-dev/ --recursive

# Check messages in the SQS queue
aws --endpoint-url=http://localhost:4566 sqs get-queue-attributes \
  --queue-url http://localhost:4566/000000000000/textract-results \
  --attribute-names ApproximateNumberOfMessages

# Check the dead-letter queue
aws --endpoint-url=http://localhost:4566 sqs get-queue-attributes \
  --queue-url http://localhost:4566/000000000000/textract-dlq \
  --attribute-names ApproximateNumberOfMessages
```

### Simulating a Textract Completion Locally

LocalStack does not emulate Textract, so the async Textract call will fail locally. To test the full flow end-to-end, you can manually publish a mock Textract completion message to the SNS topic:

```bash
# 1. First, create a scan job via the API (use a fake JWT for local testing)
# 2. Then publish a mock Textract notification:

aws --endpoint-url=http://localhost:4566 sns publish \
  --topic-arn arn:aws:sns:us-east-1:000000000000:textract-done \
  --message '{
    "JobId": "YOUR_TEXTRACT_JOB_ID_FROM_SCAN_JOB",
    "Status": "SUCCEEDED",
    "API": "AnalyzeExpense",
    "Timestamp": 1711627200000
  }'
```

The SQS consumer will pick this up and attempt to fetch the Textract result. In a local environment, the `getExpenseAnalysis` call will fail since there's no real Textract. For full local integration testing, you would need to mock the Textract service response or use a real AWS account.

### Database Access

Connect to the local PostgreSQL directly:

```bash
# Via docker compose
docker compose exec postgres psql -U postgres -d splitasy

# Or with any PostgreSQL client
psql postgresql://postgres:postgres@localhost:5432/splitasy
```

Useful queries:

```sql
-- See all scan jobs
SELECT id, status, source_type, created_at FROM scan_jobs ORDER BY created_at DESC;

-- See all receipts
SELECT id, merchant_name, total_amount, currency, status FROM receipts WHERE deleted_at IS NULL;

-- See line items for a receipt
SELECT description, quantity, unit_price, total_price FROM receipt_line_items WHERE receipt_id = 'RECEIPT_ID';
```

### Resetting Local State

```bash
# Reset everything (database data + LocalStack resources)
docker compose down -v
docker compose up -d
# Wait 10 seconds for LocalStack init
npm run migrate

# Reset just the database
docker compose exec postgres psql -U postgres -d splitasy -c "
  DROP TABLE IF EXISTS receipt_line_items CASCADE;
  DROP TABLE IF EXISTS receipts CASCADE;
  DROP TABLE IF EXISTS scan_jobs CASCADE;
  DROP TABLE IF EXISTS pgmigrations CASCADE;
"
npm run migrate
```

---

## Running Tests

```bash
# Run all tests
npm test

# Run tests in watch mode
npm run test:watch

# Type-check without emitting
npm run typecheck
```

The test suite includes:
- **Textract normalizer tests** (11 tests) — verifies receipt parsing, line item extraction, low-confidence handling, currency detection, date parsing, derived totals
- **Progress service tests** (7 tests) — verifies status-to-progress mapping for all scan states

---

## API Endpoints

All endpoints except `/health` require a valid Supabase JWT in the `Authorization: Bearer <token>` header.

| Method   | Path                       | Description                              |
|----------|----------------------------|------------------------------------------|
| `GET`    | `/health`                  | Health check (no auth)                   |
| `POST`   | `/scans`                   | Create scan job, get presigned upload URL |
| `POST`   | `/scans/:scanId/process`   | Trigger Textract processing              |
| `GET`    | `/scans/:scanId/progress`  | SSE stream of processing progress        |
| `GET`    | `/receipts`                | List receipts (paginated)                |
| `GET`    | `/receipts/:receiptId`     | Get receipt with line items              |
| `DELETE` | `/receipts/:receiptId`     | Soft-delete a receipt                    |

See `SCAN_BILL_ARCHITECTURE.md` in the project root for full request/response payload examples.

---

## Authentication

The backend does **not** manage users or sessions. Authentication is fully delegated to Supabase Auth.

1. The mobile app signs in via Supabase Auth (email/password, OAuth, etc.).
2. Supabase issues a JWT (access token).
3. The mobile app sends this JWT in the `Authorization: Bearer <token>` header on every API request.
4. The backend verifies the JWT using Supabase's JWT secret (symmetric HS256 verification via the `jose` library).
5. The `sub` claim (UUID) from the JWT becomes the `userId` used in all database queries.

For SSE endpoints (`GET /scans/:id/progress`), the JWT is passed as a query parameter `?token=<jwt>` since `EventSource` does not support custom headers.

---

## How the Upload Flow Works

```
Mobile                     Backend                    S3 (LocalStack locally)
  │                           │                            │
  │ POST /scans               │                            │
  │  { sourceType, fileName,  │                            │
  │    mimeType, fileSize }   │                            │
  │ ─────────────────────────►│                            │
  │                           │ Generate presigned PUT URL  │
  │                           │ Insert scan_job (pending)   │
  │ { scanId, uploadUrl }     │                            │
  │ ◄─────────────────────────│                            │
  │                           │                            │
  │ PUT image to uploadUrl    │                            │
  │ ───────────────────────────────────────────────────────►│
  │                           │                            │
  │ POST /scans/:id/process   │                            │
  │ ─────────────────────────►│                            │
  │                           │ HEAD object (verify upload) │
  │                           │ ───────────────────────────►│
  │                           │ Start Textract async        │
  │ { status: 'processing' }  │                            │
  │ ◄─────────────────────────│                            │
```

---

## How Textract Processing Works

1. **Backend calls** `StartExpenseAnalysis` with the S3 object location and an SNS topic for notifications.
2. **Textract processes** the receipt image asynchronously (5–30 seconds).
3. **Textract publishes** a completion notification to the SNS topic.
4. **SNS fans out** the notification to the SQS queue.
5. **The SQS consumer** (running inside the same Fastify process) picks up the message via long-polling.
6. **The consumer calls** `GetExpenseAnalysis` to fetch the full result.
7. **The normalizer** (`textract.normalizer.ts`) converts the raw Textract response into a structured `NormalizedReceipt` with merchant name, line items, totals, tax, confidence scores.
8. **The receipt and line items** are inserted into PostgreSQL.
9. **The scan job status** is updated to `completed`.

The normalizer handles edge cases:
- Missing fields default to `null`
- Missing totals are derived from line items sum
- Low-confidence fields are flagged in the `warnings` array
- Receipts with average confidence < 70% get status `needs_review`
- All monetary values are stored as integers (cents/centavos)

---

## How Progress Updates Work

The mobile app subscribes to `GET /scans/:id/progress` which returns a Server-Sent Events stream.

**Progress stages:**

| Stage          | Progress | Meaning                                 |
|----------------|----------|-----------------------------------------|
| `created`      | 0–5%     | Scan job created                        |
| `uploading`    | 5–20%    | Image uploaded to S3                    |
| `processing`   | 20–70%   | Textract is analyzing the receipt       |
| `normalizing`  | 70–90%   | Backend is normalizing extracted data   |
| `completed`    | 100%     | Receipt ready (includes `receiptId`)    |
| `failed`       | -1       | Error occurred (includes error message) |

During the `processing` stage (the longest one), the backend uses **asymptotic time-based interpolation** to give the user smooth visual feedback. Progress approaches 70% but never reaches it until Textract actually completes. This means the loader always appears to be moving.

SSE messages look like:

```
data: {"stage":"processing","progress":42,"message":"Extracting line items..."}

data: {"stage":"normalizing","progress":80,"message":"Calculating totals..."}

data: {"stage":"completed","progress":100,"receiptId":"01HX..."}
```

---

## Database Schema

Three application tables (plus the `pgmigrations` table used by node-pg-migrate):

**`scan_jobs`** — Tracks the lifecycle of each scan attempt.

| Column             | Type         | Description                                  |
|--------------------|--------------|----------------------------------------------|
| `id`               | TEXT (ULID)  | Primary key                                  |
| `user_id`          | UUID         | From Supabase auth                           |
| `status`           | TEXT         | `pending_upload` → `uploaded` → `processing` → `normalizing` → `completed` / `failed` / `timed_out` |
| `source_type`      | TEXT         | `camera` or `gallery`                        |
| `s3_key`           | TEXT         | S3 object path                               |
| `textract_job_id`  | TEXT         | Set when Textract starts                     |
| `error_message`    | TEXT         | Set on failure                               |
| `created_at`       | TIMESTAMPTZ  | Auto-set                                     |
| `updated_at`       | TIMESTAMPTZ  | Auto-updated via trigger                     |

**`receipts`** — Normalized, app-usable output of a successful scan.

| Column                  | Type         | Description                               |
|-------------------------|--------------|-------------------------------------------|
| `id`                    | TEXT (ULID)  | Primary key                               |
| `scan_job_id`           | TEXT         | FK to scan_jobs                           |
| `user_id`               | UUID         | From Supabase auth                        |
| `merchant_name`         | TEXT         | Nullable                                  |
| `total_amount`          | INTEGER      | In cents/centavos                         |
| `currency`              | TEXT         | `USD`, `COP`, etc.                        |
| `confidence`            | REAL         | 0.0 – 1.0                                |
| `status`                | TEXT         | `completed` or `needs_review`             |
| `raw_textract_response` | JSONB        | Full Textract output for reprocessing     |
| `deleted_at`            | TIMESTAMPTZ  | Soft delete                               |

**`receipt_line_items`** — Individual items extracted from a receipt.

| Column       | Type         | Description                                  |
|--------------|--------------|----------------------------------------------|
| `id`         | TEXT (ULID)  | Primary key                                  |
| `receipt_id` | TEXT         | FK to receipts (CASCADE delete)              |
| `description`| TEXT         | Item name                                    |
| `quantity`   | INTEGER      | Default 1                                    |
| `unit_price` | INTEGER      | In cents                                     |
| `total_price`| INTEGER      | In cents                                     |
| `confidence` | REAL         | 0.0 – 1.0                                   |
| `sort_order` | INTEGER      | Preserves receipt order                      |

---

## Production Deployment

Production deployment uses AWS ECS Fargate with infrastructure defined as code via AWS CDK. The backend Docker image is pushed to Amazon ECR, and CDK provisions all AWS resources.

### AWS Account Prerequisites

Before your first deployment, make sure you have:

1. An **AWS account** with admin or sufficient IAM permissions.
2. **AWS CLI configured** with credentials:
   ```bash
   aws configure
   # Enter your Access Key ID, Secret Access Key, region (us-east-1)
   ```
3. A **Supabase project** created at [supabase.com](https://supabase.com). You need:
   - Project URL (e.g., `https://abcdefgh.supabase.co`)
   - JWT Secret (found in Settings → API → JWT Secret)
   - Database connection string (found in Settings → Database → Connection string → URI)

### 1. Store Secrets in SSM Parameter Store

Sensitive values must **not** be in environment variables or code. Store them in AWS SSM Parameter Store:

```bash
# Replace values with your actual Supabase credentials

aws ssm put-parameter \
  --name "/splitasy/prod/DATABASE_URL" \
  --type "SecureString" \
  --value "postgresql://postgres.abcdefgh:YOUR_PASSWORD@aws-0-us-east-1.pooler.supabase.com:6543/postgres"

aws ssm put-parameter \
  --name "/splitasy/prod/SUPABASE_URL" \
  --type "SecureString" \
  --value "https://abcdefgh.supabase.co"

aws ssm put-parameter \
  --name "/splitasy/prod/SUPABASE_JWT_SECRET" \
  --type "SecureString" \
  --value "your-supabase-jwt-secret"
```

> **Important:** Use port `6543` (Supabase PgBouncer) in the database URL for connection pooling. ECS tasks running multiple connections will exhaust the direct connection limit quickly.

After the parameters are stored, uncomment the `secrets` block in `infra/lib/compute-stack.ts` and update the SSM parameter names to match:

```typescript
secrets: {
  DATABASE_URL: ecs.Secret.fromSsmParameter(
    ssm.StringParameter.fromSecureStringParameterAttributes(this, 'DbUrl', {
      parameterName: '/splitasy/prod/DATABASE_URL',
    }),
  ),
  SUPABASE_URL: ecs.Secret.fromSsmParameter(
    ssm.StringParameter.fromSecureStringParameterAttributes(this, 'SupaUrl', {
      parameterName: '/splitasy/prod/SUPABASE_URL',
    }),
  ),
  SUPABASE_JWT_SECRET: ecs.Secret.fromSsmParameter(
    ssm.StringParameter.fromSecureStringParameterAttributes(this, 'SupaJwt', {
      parameterName: '/splitasy/prod/SUPABASE_JWT_SECRET',
    }),
  ),
},
```

### 2. Bootstrap CDK

This is a one-time setup per AWS account/region. It creates an S3 bucket and IAM roles that CDK needs to deploy stacks:

```bash
cd infra
npm install
npx cdk bootstrap aws://YOUR_ACCOUNT_ID/us-east-1
```

### 3. Deploy Infrastructure

Deploy all 5 CDK stacks (network, storage, queues, compute, monitoring):

```bash
npx cdk deploy --context env=prod --all
```

CDK will show you a diff of what it's about to create and ask for confirmation. On the first deploy this creates:

- **VPC** with public/private subnets across 2 AZs, NAT gateway, S3 VPC endpoint
- **S3 bucket** `splitasy-receipts-prod` (encrypted, no public access, lifecycle rules)
- **SNS topic** `splitasy-textract-done-prod`
- **SQS queue** `splitasy-textract-results-prod` with DLQ (max 3 retries)
- **IAM role** for Textract → SNS publishing
- **ECR repository** `splitasy-api-prod`
- **ECS cluster** with Fargate service (0.5 vCPU, 1 GB RAM)
- **ALB** (internet-facing, sticky sessions for SSE, 120s idle timeout)
- **Auto-scaling** (1–4 tasks, scale at CPU > 70%)
- **CloudWatch** dashboard + alarms (DLQ depth, 5xx rate, CPU)
- **SNS alerting topic** `splitasy-alerts-prod`

After deployment, CDK prints outputs including the ALB DNS name and ECR repository URI. Note these down.

### 4. Build and Push the Docker Image

```bash
# Get the ECR repository URI from CDK output (or look it up)
ECR_REPO=$(aws ecr describe-repositories --repository-names splitasy-api-prod --query 'repositories[0].repositoryUri' --output text)

# Authenticate Docker with ECR
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin $ECR_REPO

# Build and push (from the SplitEasyBackend directory)
cd ..  # back to SplitEasyBackend root
docker build --platform linux/amd64 -t $ECR_REPO:latest .
docker push $ECR_REPO:latest
```

> **Important for Apple Silicon (M1/M2/M3) users:** The `--platform linux/amd64` flag is required because ECS Fargate runs x86_64. Without it, the container will fail to start.

### 5. Run Database Migrations Against Supabase

Migrations need to run against your production Supabase PostgreSQL:

```bash
# Use the direct connection URL (port 5432, not the pooler)
DATABASE_URL="postgresql://postgres.abcdefgh:YOUR_PASSWORD@aws-0-us-east-1.pooler.supabase.com:5432/postgres" \
  npm run migrate
```

> **Note on RLS policies:** The migration files include `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` and `CREATE POLICY ... USING (user_id = auth.uid())`. These will work on Supabase PostgreSQL because `auth.uid()` is a built-in Supabase function. These policies provide defense-in-depth — the backend already filters by `user_id` in all queries.

### 6. Deploy the Application

After pushing the image, update the ECS service to use it:

```bash
cd infra
npx cdk deploy splitasy-prod-compute --context env=prod --context imageTag=latest
```

ECS will perform a rolling deployment:
1. Launch a new task with the new image.
2. Wait for the new task to pass health checks (`GET /health`).
3. Drain connections from the old task.
4. Stop the old task.

This takes about 2–3 minutes with zero downtime.

### 7. Verify the Deployment

```bash
# Get the ALB DNS from CDK output
ALB_DNS=$(aws cloudformation describe-stacks --stack-name splitasy-prod-compute --query 'Stacks[0].Outputs[?OutputKey==`AlbDns`].OutputValue' --output text)

# Health check
curl http://$ALB_DNS/health
# → {"status":"ok","timestamp":"2026-03-28T..."}
```

The API is now live at `http://<ALB_DNS>`. For production:
- Point your custom domain to the ALB DNS via a CNAME record.
- Add an HTTPS listener with an ACM certificate (you can add this to the CDK compute stack).
- Update the mobile app to use the production URL.

---

## CI/CD Pipeline

The project includes a GitHub Actions workflow at `.github/workflows/deploy.yml`.

### How It Works

```
Push to main (SplitEasyBackend/** changed)
  │
  ├── Job: test
  │   ├── npm ci
  │   ├── npm run typecheck
  │   └── npm test
  │
  └── Job: deploy (only on main, after tests pass)
      ├── Authenticate with AWS via OIDC (role assumption)
      ├── Login to ECR
      ├── docker build + push (tagged with git SHA)
      └── cdk deploy (uses the git SHA as imageTag)
```

Pull requests run the `test` job only (typecheck + tests). Merges to `main` trigger the full deploy.

### Setting Up GitHub Actions

1. **Create an OIDC provider in AWS** for GitHub Actions (one-time):
   ```bash
   aws iam create-open-id-connect-provider \
     --url https://token.actions.githubusercontent.com \
     --client-id-list sts.amazonaws.com \
     --thumbprint-list 6938fd4d98bab03faadb97b34396831e3780aea1
   ```

2. **Create an IAM role** that GitHub Actions can assume:
   ```bash
   # Create the trust policy
   cat > trust-policy.json << 'EOF'
   {
     "Version": "2012-10-17",
     "Statement": [{
       "Effect": "Allow",
       "Principal": { "Federated": "arn:aws:iam::YOUR_ACCOUNT_ID:oidc-provider/token.actions.githubusercontent.com" },
       "Action": "sts:AssumeRoleWithWebIdentity",
       "Condition": {
         "StringEquals": { "token.actions.githubusercontent.com:aud": "sts.amazonaws.com" },
         "StringLike": { "token.actions.githubusercontent.com:sub": "repo:YOUR_GITHUB_ORG/YOUR_REPO:ref:refs/heads/main" }
       }
     }]
   }
   EOF

   aws iam create-role \
     --role-name splitasy-github-deploy \
     --assume-role-policy-document file://trust-policy.json

   # Attach permissions (admin for CDK — scope down for production)
   aws iam attach-role-policy \
     --role-name splitasy-github-deploy \
     --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
   ```

3. **Add the role ARN as a GitHub secret:**
   - Go to your repo → Settings → Secrets and variables → Actions
   - Add `AWS_DEPLOY_ROLE_ARN` = `arn:aws:iam::YOUR_ACCOUNT_ID:role/splitasy-github-deploy`

After this, every push to `main` that changes files in `SplitEasyBackend/` will automatically test, build, and deploy.

---

## Infrastructure Stacks

The CDK code in `infra/` defines 5 stacks:

| Stack            | Resources Created                                                  |
|------------------|--------------------------------------------------------------------|
| **NetworkStack** | VPC, public/private subnets, NAT gateway, S3 VPC endpoint         |
| **StorageStack** | S3 bucket (encrypted, lifecycle rules, CORS for mobile uploads)   |
| **QueueStack**   | SNS topic, SQS queue + DLQ, Textract → SNS IAM role               |
| **ComputeStack** | ECR repo, ECS cluster + Fargate service, ALB, auto-scaling        |
| **MonitoringStack** | CloudWatch dashboard, alarms (DLQ, CPU, 5xx), alerting SNS topic |

All stacks are parameterized by environment (`dev`, `staging`, `prod`). Each environment gets its own isolated resources.

---

## Environment Separation

```bash
# Deploy dev
npx cdk deploy --context env=dev --all

# Deploy staging
npx cdk deploy --context env=staging --all

# Deploy prod
npx cdk deploy --context env=prod --all
```

Each environment creates separate:
- S3 bucket (`splitasy-receipts-dev`, `-staging`, `-prod`)
- SQS queues
- ECS service and cluster
- CloudWatch dashboards
- SSM parameters (store secrets per-env: `/splitasy/dev/...`, `/splitasy/prod/...`)

Dev/staging share a single NAT gateway (cost saving). Prod gets redundant NAT gateways across AZs.

---

## Monitoring and Alerting

After deploying the monitoring stack, you get:

**CloudWatch Dashboard** (`splitasy-{env}`):
- ECS CPU and memory utilization
- ALB request count and response times
- DLQ message count

**CloudWatch Alarms** (notify via SNS → email/Slack):
- `splitasy-{env}-dlq-not-empty` — Dead letter queue has messages (Textract processing failures)
- `splitasy-{env}-ecs-cpu-high` — CPU > 80% for 15 minutes
- `splitasy-{env}-alb-5xx` — More than 10 5xx responses in 5 minutes

To subscribe to alerts via email:

```bash
aws sns subscribe \
  --topic-arn arn:aws:sns:us-east-1:YOUR_ACCOUNT:splitasy-alerts-prod \
  --protocol email \
  --notification-endpoint your-email@example.com
```

---

## Operational Runbook

**View logs:**
```bash
# Stream live logs from ECS
aws logs tail /ecs/splitasy-api-prod --follow

# Search for errors
aws logs filter-log-events \
  --log-group-name /ecs/splitasy-api-prod \
  --filter-pattern "ERROR"
```

**Check for stuck scan jobs:**
```sql
-- Jobs stuck in 'processing' for more than 2 minutes
SELECT id, status, updated_at, textract_job_id
FROM scan_jobs
WHERE status = 'processing'
  AND updated_at < now() - interval '2 minutes';
```

**Check the dead-letter queue:**
```bash
aws sqs get-queue-attributes \
  --queue-url https://sqs.us-east-1.amazonaws.com/YOUR_ACCOUNT/splitasy-textract-dlq-prod \
  --attribute-names ApproximateNumberOfMessages
```

**Manually redrive DLQ messages** (retry failed Textract processing):
```bash
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:us-east-1:YOUR_ACCOUNT:splitasy-textract-dlq-prod \
  --destination-arn arn:aws:sqs:us-east-1:YOUR_ACCOUNT:splitasy-textract-results-prod
```

**Force a new deployment** (e.g., after updating SSM secrets):
```bash
aws ecs update-service \
  --cluster splitasy-prod \
  --service splitasy-api-prod \
  --force-new-deployment
```

**Scale manually:**
```bash
aws ecs update-service \
  --cluster splitasy-prod \
  --service splitasy-api-prod \
  --desired-count 3
```

---

## Cost Estimates

Monthly cost at MVP scale (~100 daily users, ~1,000 scans/month):

| Service                          | Estimated Cost |
|----------------------------------|----------------|
| ECS Fargate (1 task, 0.5 vCPU)  | ~$15           |
| ALB                              | ~$18           |
| NAT Gateway                      | ~$32           |
| S3 (10 GB images)                | ~$0.25         |
| Textract (1,000 pages)           | ~$10           |
| SQS / SNS                        | ~$0 (free tier)|
| CloudWatch Logs (5 GB)           | ~$2.50         |
| Supabase (free tier)             | $0             |
| **Total**                        | **~$78/month** |

> The NAT Gateway is the largest cost. To reduce it to ~$46/month, consider using VPC Interface Endpoints for SQS and Textract alongside the existing S3 Gateway Endpoint.
