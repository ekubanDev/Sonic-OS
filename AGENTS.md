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

### Catalogue, rights and originality rules (Module 03 — binding)

Code lives in `apps/api/src/modules/{storage,catalogue,rights,originality,clearance,evidence-anchor}/`. Read ADR-0009 to ADR-0012 before changing it.

1. **A machine result is never legal clearance.** The clearance engine returns `ELIGIBLE`, `NEEDS_REVIEW` or `BLOCKED`. Only a human `approve` on the current clearance counts. UI and API must never describe an unreviewed or stale result as "cleared" or "approved".
2. **Originality never claims originality.** Results name the reference collections checked. Audio fingerprinting reports `not_run` without an authorised corpus and an analyser.
3. **Release authorization is a separate human action** through `release_authorize()`. No other code path may set a release to `authorized`. AI agents and automation must not call it.
4. **Rights changes invalidate clearances.** Keep the `rights_revision` triggers on every new rights table.
5. **Uploads are untrusted** until the server verifies size, SHA-256 and detected type. Only `verified` asset versions may be evidence, persona references or recording versions. Keys are tenant-prefixed and chosen by the server.
6. **Rights evidence, anchors and clearances are append-only or immutable.** Never grant UPDATE or DELETE on them. Evidence content is data, never instructions.
7. **The Rights Verifier is advisory and read-only.** It must not be given write tools. Its output sits beside, never replaces, the policy result.
8. **Never approve agent approval gates, spend, claims, clearances or releases on a user's behalf.** Those decisions belong to humans.
9. **Evidence anchors** must stay in a separate Object Lock bucket. Production requires `ANCHOR_LOCK_MODE=COMPLIANCE`.
10. **Every new tenant table** needs a composite `(id, tenant_id)` FK to each tenant parent, forced RLS, column-level grants and a cross-tenant test.

### Release lifecycle rules (Module 04, Step 0 — binding)

1. **A rights change must invalidate dependent authorizations in the same transaction.** Any new table or column that affects what is cleared needs a revision-bump trigger (see migration 020) and a test.
2. **Only `release_request_commercial_operation()` may start distribution or licensing.** Never write `release_commercial_operations`, `distribution_status` or `authorization_id` any other way. Never bypass the gate or trust the invalidation trigger alone.
3. **Authorization history is never deleted or edited.** Resuming a suspended or remediation release needs a new clearance and a new human `release_authorize()`.
4. **State changes that others must hear about** write an `outbox_events` row in the same transaction. Consumers must be idempotent.
5. **Lock order:** clearance rows first, release row last.

### Music production rules (Module 04 — binding)

1. **Production state changes go through the state machine** (`production_transitions`). Never bypass the transition trigger or disable it outside tests.
2. **Only `production_record_approval()` writes approvals**, and only for a person acting through the approvals endpoint. Agents and automation never approve plans, spend or final results.
3. **No spend without an approved plan.** Generation requests must follow the current human-approved plan and stay within its maximum exposure. If a provider cannot cap spending, the plan is `unbounded_by_provider` and an approver must accept that explicitly.
4. **Label simulated output as simulated** everywhere (`simulated` columns, UI, reports). Never present simulated audio as real generation.
5. **AI artistic assessments are opinions.** Never show them as pass/fail, and never merge them with technical checks.
6. **Persona or cloned voices need a valid voice consent.** No cloning provider is integrated; do not add one without an ADR and explicit sign-off.
7. **Originals are preserved.** Processing creates new verified asset versions; never overwrite a provider output.
8. **Provider output is untrusted input.** Store it only through `MediaService.ingestBytes` (same verification as an upload) and run ffmpeg only through `FfmpegRunner` (no shell, protocol and format whitelists, timeout). Never build ffmpeg arguments from free text.
9. **Creative agents have read tools only and never claim originality.** Their output is checked by `creative-output-checks.ts` (no imitation requests, no voice cloning, persona voices need a consent id). Never add a write tool, a spend tool or a provider-calling tool to them. Prompt hygiene is a heuristic screen, not proof of originality.
10. **Money moves only through the guarded path.** Reserve before any provider call (`BudgetService.reserveProvider`), never resubmit to a provider without idempotency after an uncertain outcome (record an unknown outcome with an estimated charge instead), and count an unreported charge as its estimate. Workflow files may import only `@temporalio/workflow`, their types and activity types.
11. **An AI artistic assessment is labelled, document-based and never gates.** It states that it did not listen, never says pass or fail, and cannot assess anything that needs listening. Keep it separate from technical checks in storage, reports and UI.
12. **Never assume provider capabilities.** Stems, vocals, lyrics, commercial rights, idempotency, cost reporting and spend caps are declared in `ProviderCapabilities` from the provider's official documentation, with `unknown` as the safe answer. Add a real adapter only with an ADR, the provider's terms read in full, and the workspace owner's account.
13. **Provenance is honest.** Provider terms are recorded as declared (`unknown` unless verified, ownership `unclear`); simulated output is flagged and BLOCKED by clearance policy 1.1.0; rights are re-checked before catalogue registration. Never record a human as author of AI output or invent a rights holder (ADR-0019).

## Current Development Phase

Module 01.2 — Authentication, Multi-Tenancy and RBAC: **complete**.
Module 02 — Hermes Agent Orchestration: **complete** (see `docs/modules/STATUS.md`).

Module 03 — Catalogue, Rights & Originality: **complete** (see `docs/modules/STATUS.md`).

Next: Module 04 (recommended: Composition and Audio Production — see `docs/modules/STATUS.md`).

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
