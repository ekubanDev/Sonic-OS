# SONIC OS

Modular-monolith foundation for the SONIC OS music and entertainment platform.

**Implemented:**
- Module 01.2: authentication, multi-tenancy and role-based access control.
- Module 02: Hermes agent orchestration, with Temporal workflows, the policy engine and the Agent Control Center.

See [module status](docs/modules/STATUS.md).

## Prerequisites

- Node.js **22.12+**. Run `nvm use` to pick up `.nvmrc`.
- pnpm 10+ (`corepack enable`)
- Docker with Compose
- Intel Macs only: Xcode Command Line Tools, because `argon2` compiles from source there.

## Start

```bash
cp .env.example .env          # then replace every placeholder (see below)
docker compose up -d          # postgres :5433, redis :6380, minio :9000/9001, mailpit :1025/8025, temporal :7233 (UI :8233)
pnpm install
pnpm db:migrate               # creates the sonic_app role and the schema
pnpm dev:api                  # http://localhost:3000/api/v1/health
pnpm dev:worker               # Temporal worker for agent workflows
pnpm dev:web                  # http://localhost:5180
```

### Agent runtime (Module 02)

`AGENT_RUNTIME=fake` (the default) runs agents on a deterministic offline runtime. No model calls are made and nothing is spent.

To use real models through the dedicated Hermes instance:

```bash
cp infra/hermes/hermes.env.example infra/hermes/hermes.env   # set API_SERVER_KEY + provider keys
docker compose --profile hermes up -d hermes                  # http://127.0.0.1:8650 (loopback only)
# root .env: AGENT_RUNTIME=hermes, HERMES_API_URL, HERMES_API_KEY (= API_SERVER_KEY)
```

Provider API keys belong **only** in `infra/hermes/hermes.env`. The API and worker never need them. Agent work above your workspace's approval threshold waits in **Agents → Approval queue** for a human decision.

### Media storage and evidence anchoring (Module 03)

MinIO (`docker compose up -d minio`) provides S3-compatible storage on `http://localhost:9000`. Set `S3_ACCESS_KEY` and `S3_SECRET_KEY` in `.env`; the same values must match the MinIO root credentials in `docker-compose.yml`.

- **Media bucket** (`S3_BUCKET`): holds uploads. Files wait in `quarantine/` until the server verifies size, SHA-256 and file type. The API creates the bucket and a one-day expiry rule for `quarantine/` on first use.
- **Anchor bucket** (`S3_ANCHOR_BUCKET`): holds evidence-chain anchors. It is created **with Object Lock** (this can only be set at creation). Local development uses `ANCHOR_LOCK_MODE=GOVERNANCE` with `ANCHOR_RETENTION_DAYS=1`. Production must use `COMPLIANCE` with at least 365 days, ideally in a separate cloud account.
- **Worker:** `pnpm dev:worker` also removes abandoned uploads every 10 minutes and anchors evidence every `ANCHOR_INTERVAL_SECONDS` (300).
- **Check anchors:** `GET /api/v1/evidence-anchors/verify` (needs `agent_logs:read`).
- `STORAGE_PROVIDER=fake` is for unit tests only and is refused in production.

Emails (verification, password reset, invitations) are caught by Mailpit. Read them at **http://localhost:8025**.

### Secrets

Generate local values with `openssl rand -base64 48` for `JWT_SECRET`, and `openssl rand -hex 24` for `APP_DB_PASSWORD`. Use the same `APP_DB_PASSWORD` inside `DATABASE_URL` and `TEST_DATABASE_URL`.

The API refuses to start if:
- `JWT_SECRET` is shorter than 32 characters;
- `JWT_SECRET` or `DATABASE_URL` still contains a placeholder;
- `COOKIE_SECURE=false` in production.

### Upgrading an existing Module 01 database

If you applied `001_foundation.sql` manually with psql, run this once, then `pnpm db:migrate`:

```bash
pnpm db:migrate --baseline=001_foundation
```

## Tests

```bash
pnpm test:api     # Jest: unit + integration + security (needs docker postgres, redis, minio and the Temporal dev server)
pnpm test:web     # Vitest + Testing Library
pnpm test         # both
HERMES_LIVE=1 pnpm --filter @sonic/api exec jest --selectProjects integration --testPathPatterns hermes-live   # real Hermes; spends a little
```

Integration tests need the Docker Postgres and Temporal services. They use the `sonic_test` database and the `sonic-test` Temporal namespace.

Integration tests drop and recreate the `sonic_test` database from migrations on each run. The runner refuses to drop any database whose name doesn't end in `_test`.

## Documentation

- [API contract: auth, tenancy, RBAC](docs/api/auth.md)
- [Database migrations & roles](docs/database/migrations.md)
- [Catalogue, rights and originality API](docs/api/catalogue-rights.md)
- [Module implementation status](docs/modules/STATUS.md)
- [API contract: agent orchestration](docs/api/agents.md)
- [Module status & roadmap](docs/modules/STATUS.md)
- Architecture decisions:
  - [SQL/pg](docs/adr/0001-sql-migrations-and-raw-pg.md)
  - [RLS isolation](docs/adr/0002-tenant-isolation-with-rls.md)
  - [Tokens & sessions](docs/adr/0003-token-and-session-strategy.md)
  - [RBAC model](docs/adr/0004-rbac-model.md)
  - [Runtime/dependencies](docs/adr/0005-runtime-and-dependency-choices.md)
  - [Temporal orchestration](docs/adr/0006-temporal-orchestration.md)
  - [Hermes integration & tool boundary](docs/adr/0007-hermes-integration.md)
  - [Budgets, approvals & evidence](docs/adr/0008-agent-budgets-approvals-evidence.md)
  - [Exposure limits & source provenance](docs/adr/0009-agent-exposure-limits-and-provenance.md)
  - [Media storage](docs/adr/0010-media-storage.md)
  - [Rights model & clearance](docs/adr/0011-rights-model-and-clearance.md)
  - [Evidence anchoring](docs/adr/0012-evidence-anchoring.md)
  - [Release authorization lifecycle](docs/adr/0013-release-authorization-lifecycle.md)
  - [Production domain & state machine](docs/adr/0014-production-domain-and-state-machine.md)
  - [Music provider gateway, provider research & audio pipeline](docs/adr/0015-music-provider-gateway-and-audio-pipeline.md)
  - [Creative production agents](docs/adr/0016-creative-production-agents.md)
  - [Production workflow & provider spend](docs/adr/0017-production-workflow-and-spend.md)
  - [AI artistic assessment & cost visibility](docs/adr/0018-ai-artistic-assessment-and-cost-visibility.md)

## Security notes

- All credentials in `docker-compose.yml` are for **local development only**.
- The API connects as `sonic_app`, a non-owner role without `BYPASSRLS`. Tenant isolation is enforced by PostgreSQL row-level security even if application code has a bug.
- Refresh tokens are kept in `httpOnly`, `SameSite=Strict` cookies. Access tokens are held only in browser memory.
- Before deploying, still to do:
  - HTTPS with `COOKIE_SECURE=true`;
  - set `TRUST_PROXY` correctly;
  - Redis-backed rate limiting for multiple replicas;
  - a real email provider;
  - a breached-password check;
  - multi-factor authentication for owners and admins.
