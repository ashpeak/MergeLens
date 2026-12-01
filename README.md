# MergeLens

AI-powered GitHub pull request risk analysis and code review.

MergeLens combines deterministic code analysis with AI-assisted review to explain what changed, what could break, and which tests should run before a merge. It separates webhook ingestion from background analysis and delivers structured reports through a dashboard and GitHub feedback.

## Capabilities

- **GitHub integration:** signed webhooks, OAuth sessions, installation-scoped access, and authorized PR recheck commands.
- **Asynchronous processing:** persisted webhook events, an enqueue outbox, BullMQ retries, stale-event protection, and publication coordination.
- **Context-aware analysis:** diff parsing, repository indexing, Tree-sitter analysis of JavaScript and TypeScript, deterministic risk scoring, and impacted test recommendations.
- **AI-assisted review:** specialist review passes, structured reports, changed-line evidence verification, and encrypted bring-your-own-key (BYOK) settings.
- **GitHub feedback:** PR summary comments and evidence-backed inline findings, with fingerprint-based deduplication across rechecks.
- **Dashboard:** repository and PR history, analysis status, risk reports, AI settings, and a sample-data demo.

## Architecture

```mermaid
flowchart TD
    GH[GitHub App] -->|Signed webhooks| API[Fastify API]
    API -->|Events and outbox| DB[(PostgreSQL)]
    API --> Q[Redis / BullMQ]
    Q --> W[Analysis worker]
    W -->|Fetch PR and repository context| GH
    W --> A[Diff and AST analysis]
    A --> R[Risk scoring and test recommendations]
    R --> L[AI review and evidence validation]
    L --> DB
    L --> P[Publication coordination]
    P -->|Summary and inline findings| GH
    WEB[Next.js dashboard] --> API
```

Webhook handlers verify and persist events before scheduling work; expensive analysis runs in a separate worker.

## Stack

| Layer | Technologies |
| --- | --- |
| API and worker | Node.js, TypeScript, Fastify, Zod |
| Persistence and queue | PostgreSQL, Prisma, Redis, BullMQ |
| Review engine | Tree-sitter, deterministic rules, Google Gen AI SDK, AI provider abstraction |
| Web | Next.js, React, TypeScript, Lucide |
| Tooling | npm workspaces, Docker Compose, Vitest |

The monorepo contains `apps/api` (API and worker), `apps/web` (dashboard), and `packages/shared` (shared types and demo data).

## Local development

Prerequisites: Node.js 22.12+ (Node 22 LTS recommended), npm 10+, and Docker with Compose.

In a fresh clone, install dependencies and start PostgreSQL and Redis:

```bash
npm ci
docker compose up -d
```

Create `apps/api/.env` with local development settings:

```dotenv
DATABASE_URL=postgresql://mergelens:mergelens@localhost:5432/mergelens
REDIS_URL=redis://localhost:6379
LLM_PROVIDER=mock
APP_BASE_URL=http://localhost:3000
API_BASE_URL=http://localhost:4000
```

Create `apps/web/.env`:

```dotenv
NEXT_PUBLIC_API_BASE_URL=http://localhost:4000
```

Initialize the **new local database**, then start the development processes:

```bash
npm run db:generate
npm run db:deploy
npm run dev
```

In a separate terminal, run `npm run worker`.

- Dashboard: http://localhost:3000
- Sample-data demo: http://localhost:3000/demo (also supports an offline fixture fallback).
- API: http://localhost:4000
- Health probes: `GET /api/health` (liveness) and `GET /api/ready` (PostgreSQL and Redis readiness).

## GitHub and AI configuration

For live GitHub integration, create a GitHub App and install it on a test repository.

- Repository permissions: Contents and Metadata (read); Pull requests and Issues (read/write).
- Subscribe to Pull request and Issue comment events. Use an HTTPS tunnel for `/api/github/webhooks`; use `http://localhost:4000/api/auth/github/callback` for local OAuth.
- Set `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (escaped newlines), `GITHUB_WEBHOOK_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and a strong `SESSION_SECRET` in the API environment.
- Use `/mergelens review` or `/mergelens recheck` on a PR to request another analysis. Optional Check Runs require Checks read/write permission and `MERGELENS_ENABLE_GITHUB_CHECKS=true`.

The mock provider requires no AI credentials. For Vertex AI, configure `LLM_PROVIDER=vertex`, `GOOGLE_CLOUD_PROJECT`, `GOOGLE_CLOUD_LOCATION`, `GOOGLE_GENAI_MODEL`, and Google Application Default Credentials. BYOK supports compatible Chat Completions endpoints; configure a random 256-bit `BYOK_ENCRYPTION_KEY` before storing provider credentials. Never commit real credentials or environment files.

## Validation

```bash
npm run build
npm test
npm run typecheck
npm run eval:quality --workspace @mergelens/api
```

Offline evaluation covers deterministic findings and AI-candidate evidence anchoring; it does not measure real-model defect detection accuracy.

## Project status

MergeLens is a source-code portfolio project, not publicly deployed. The demo uses synthetic data. Live Redis job processing, real-model review quality, and end-to-end GitHub publication and OAuth installation synchronization still require acceptance testing. Remote autofix is intentionally disabled.
