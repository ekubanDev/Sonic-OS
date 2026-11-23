# SONIC OS — AI Development Instructions

## Project Overview

SONIC OS is a hybrid autonomous music and entertainment ecosystem that creates original music and music videos, distributes approved content, and generates revenue through streaming, licensing, subscriptions, and commercial production.

## Technology Stack

- Backend: Node.js, NestJS, TypeScript
- Frontend: React, TypeScript, React-Bootstrap
- Database: PostgreSQL
- Cache: Redis
- Storage: S3-compatible object storage
- Agent orchestration: Hermes agents
- Workflow engine: Temporal
- Infrastructure: Docker

## Architecture Rules

1. Use a modular monolith architecture initially.
2. Follow domain-driven modular boundaries.
3. Use strict TypeScript typing.
4. Implement tenant-aware data access and RBAC.
5. Validate API requests and responses.
6. Use secure JWT authentication and refresh-token rotation.
7. Implement structured logging and error handling.
8. Write unit, integration, and security tests.
9. Document technical decisions and implementation trade-offs.
10. Preserve backward compatibility unless changes are explicitly approved.

## AI Agent Architecture

The Hermes Overseer coordinates specialist agents for:

- Market intelligence
- Music composition
- Audio production
- Video production
- Rights verification
- Distribution
- Marketing
- Licensing
- Revenue management

All agent actions must follow explicit permissions, budgets, and approval policies.

### Agent implementation rules (Module 02 — binding for all agent work)

Code lives in `apps/api/src/modules/agents/`. Read ADR-0006, ADR-0007 and ADR-0008 before changing it.

1. **Hermes is a reasoning runtime only.** SONIC uses a dedicated Hermes instance (`docker compose --profile hermes`) with every native toolset, memory and unattended approval disabled. Never point SONIC at a personal `~/.hermes` profile and never enable Hermes-native tools for it.
2. **Business code depends on the `AgentRuntime` port**, never on Hermes directly. Only verified, documented Hermes endpoints may be used (`/v1/capabilities`, `/v1/runs*`, `/health`); do not invent SDK methods.
3. **Agents cannot act.** They return JSON. Tool use is a *request* evaluated by `tool-policy.ts` and executed by SONIC under RLS as the initiating user. An agent never exceeds the permissions of the human who started the run.
4. **Untrusted content** (user objectives, other agents' outputs, tool results) enters prompts only through `buildPrompt()` inside `<untrusted_data>` blocks. Security rules live in code (`prompting.ts`), not in the agent catalogue.
5. **Temporal determinism:** `orchestration/workflows.ts` may import only `@temporalio/workflow` and `./types`. Every side effect (DB, Hermes, clocks, policy) is an activity. Activities must be idempotent (deterministic keys, `ON CONFLICT`, state guards).
6. **Budgets and approvals are enforced server-side** before any runtime call. Publishing and financial tools must not be registered without an approval gate, an ADR and explicit sign-off.
7. **Agent versions are immutable.** Change behaviour by adding a new version in a new migration. Evidence tables are append-only and hash-chained; never grant UPDATE/DELETE on them.
8. **New agents** start `inactive` with a `status_reason` until their underlying service exists and is tested.

## Current Development Phase

Module 01.2 — Authentication, Multi-Tenancy and RBAC: **complete**.
Module 02 — Hermes Agent Orchestration: **complete** (see `docs/modules/STATUS.md`).

Next: Module 03 (recommended: Catalog, Rights & Originality foundation — see `docs/modules/STATUS.md`).

Implement incrementally, test each module, and document all database migrations and API contracts.

## Security Requirements

- Never hardcode credentials.
- Enforce tenant isolation.
- Apply least-privilege authorization.
- Protect sensitive financial and intellectual-property records.
- Require authorization before irreversible publishing or financial actions.

## Development Workflow

Before implementing a module:

1. Inspect the existing project structure.
2. Identify reusable components and dependencies.
3. Present an implementation plan.
4. Implement the smallest complete working increment.
5. Run tests and resolve failures.
6. Document changes and remaining tasks.
