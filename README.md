# SONIC OS — Module 01 foundation scaffold

This is a **development scaffold**, not a completed secure production system. Authentication, complete RBAC, Hermes integration, approval workflows, media ingestion, and CI are upcoming tasks.

## Prerequisites
- Node.js 22+
- pnpm 10+ (`corepack enable`)
- Docker with Compose

## Start
```bash
cp .env.example .env
docker compose up -d
pnpm install
pnpm dev:api
# In another terminal:
pnpm dev:web
```

API: http://localhost:3000/api/v1/health
Dashboard: http://localhost:5173

## Database migration
```bash
docker compose exec -T postgres psql -U sonic -d sonic < database/001_foundation.sql
```

## Security notes
- All bundled passwords are **local development only**. Replace them before deployment.
- The scaffold does not expose protected business endpoints. Add JWT/OIDC auth before doing so.
- PostgreSQL RLS needs a non-owner application role and transaction-scoped tenant context.
- No model, payment or distributor credentials are bundled.
- Do not deploy this scaffold as-is to a public server.

## Next steps
1. Implement identity and tenant-aware authentication.
2. Add migrations and typed database access.
3. Build project CRUD and catalog.
4. Integrate Hermes through a versioned adapter.
5. Add tests, CI, and production hardening.
