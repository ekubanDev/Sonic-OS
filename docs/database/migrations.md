# Database migrations

Migrations are plain SQL files in `database/`, named `NNN_snake_case.sql`. They are applied in order by `apps/api/src/database/migrator.ts`, which records each one in `schema_migrations` along with a SHA-256 checksum. See ADR-0001.

## Commands

```bash
pnpm db:migrate              # migrate the dev database (MIGRATION_DATABASE_URL)
pnpm db:migrate:test         # create + migrate sonic_test (integration tests do this automatically)
pnpm db:migrate --baseline=001_foundation   # one-off: mark a hand-applied migration as applied
```

After migrating, the runner sets the `sonic_app` login password from `APP_DB_PASSWORD`, so that credential never appears in a SQL file.

**Upgrading a database created with the Module 01 scaffold.** If you applied `001_foundation.sql` by hand with psql, run the `--baseline=001_foundation` command once. Then run `pnpm db:migrate`.

## Rules

1. Never edit a migration that has already been applied. The runner refuses to continue if a checksum changes. Fix forward with a new file.
2. Each file runs in one transaction, so don't use statements that can't run in a transaction (for example `CREATE INDEX CONCURRENTLY`). Split those into their own migration and handle them manually.
3. Every new tenant-scoped table must:
   - include `tenant_id UUID NOT NULL REFERENCES tenants(id)`;
   - `ENABLE ROW LEVEL SECURITY` and add policies using `app_current_tenant_id()`;
   - `GRANT` only the operations and columns that `sonic_app` actually needs;
   - get a test in `apps/api/test/rls.int-spec.ts` proving cross-tenant reads and writes fail.
4. A new `SECURITY DEFINER` function must:
   - `SET search_path = pg_catalog, public, pg_temp`;
   - `REVOKE ALL … FROM PUBLIC`, then `GRANT EXECUTE … TO sonic_app`.

   A test checks both conditions automatically.
5. Keep `PERMISSIONS` in `apps/api/src/modules/rbac/permissions.ts` in sync with every permission seed (004, 007, …). A unit test parses all migrations to catch drift.
6. Agent versions are immutable. Change an agent by inserting a new version with `is_current` moved to it, in a new migration.
7. Evidence tables must stay append-only (no UPDATE or DELETE grants) and keep the hash-chain trigger.
8. Any table that references a tenant-scoped parent must use a composite `(parent_id, tenant_id)` foreign key.

## Migration log

| Id | Module | Summary |
|---|---|---|
| `001_foundation` | 01 | `tenants`, `projects`, `projects` RLS policy (pre-existing) |
| `002_identity_rbac` | 01.2 | `citext`; `tenants` gains `slug`, `status`, `updated_at`. New tables: `users`, `permissions`, `roles`, `role_permissions`, `memberships`, `refresh_tokens`, `email_verification_tokens`, `password_reset_tokens`, `invitations`, `audit_events`. `projects` gains `created_by`, `updated_at` and checks. Triggers: `updated_at` maintenance, role-belongs-to-tenant. |
| `003_rls_app_role` | 01.2 | `sonic_app` role (NOSUPERUSER, NOBYPASSRLS). Context helpers. Column-level grants. RLS policies on all tables. Eight `SECURITY DEFINER` entry points for pre-auth flows. Last-owner trigger. |
| `004_seed_rbac` | 01.2 | 16 permissions; system roles owner/admin/manager/creator/viewer with their permission sets. |
| `005_agent_orchestration` | 02 | Agent catalogue (`agent_definitions`, immutable `agent_versions`, `agent_capabilities`, `agent_tool_permissions`). Tenant execution state: `agent_runs`, `agent_tasks`, `agent_task_attempts`, `workflow_instances`, `approval_requests`, `approval_decisions`, `budget_policies`, `budget_reservations`, `model_usage`, `agent_tool_invocations`, `workflow_events`, `agent_execution_logs`. Money is stored in micro-dollars. |
| `006_agent_rls` | 02 | Composite `(id, tenant_id)` foreign keys, because plain FKs bypass RLS. Column-level grants. Forced RLS on all 12 tenant tables. A read-only catalogue policy. Terminal-state lock triggers. A single, unexpired approval decision. Per-run hash chain (`evidence_hash_chain`, time-zone-independent `evidence_canonical`) and the `verify_run_evidence()` function. |
| `007_agent_seed` | 02 | 7 agent permissions mapped to roles (owners and managers approve, only owners change budgets). The 15 SONIC agents: overseer, market_scout and ar_director active at v1.0.0; 12 inactive at v0.1.0 with a reason. Capabilities and tool allow-lists. |
| `008_catalogue` | 03 | `artists`, versioned immutable `artist_personas` and `artist_persona_references`, `musical_works`, `composition_versions`, `recordings`, `audiovisual_works`, `media_assets`, immutable `media_asset_versions` (quarantined, then verified or rejected; key CHECK pins the tenant prefix), `recording_versions` (verified assets only), `releases`, `release_tracks` (frozen once not draft). `projects` is extended in place (`artist_id`, `project_type`, `brief`, `target_date`) for backward compatibility. |
| `009_catalogue_rls` | 03 | Composite tenant FKs, forced RLS, column-level grants, terminal-state triggers. Permissions `catalogue:read/write/archive`, `media:upload/download`, `releases:manage`. |
| `010_media_uploads` | 03 | Upload ledger (`media_uploads`) and the `media_list_abandoned_uploads()` definer function for the tenant-less cleanup worker. |
| `011_rights` | 03 | `rights_subjects` (with `rights_revision`), `rights_holders`, hash-chained `evidence_records`, `creative_contributions`, `ownership_claims`, `license_agreements`, `rights_grants`, `consent_records`, `royalty_split_sets` and allocations, `model_license_versions`, `generation_provenance`, `rights_disputes`, `rights_evidence_links`. Triggers: revision bump, verified-asset-only evidence, share and exclusivity checks. |
| `012_rights_rls` | 03 | Composite FKs, forced RLS, grants, `verify_rights_evidence()`. Permissions `rights:read/write/review`, `consent:manage`, `originality:read/run`, `releases:authorize`. |
| `013_originality` | 03 | `reference_corpora` (licensed corpora need evidence), `reference_corpus_entries`, `originality_assessments`, `originality_results` (closed finding vocabulary; fingerprints need an authorised corpus), `sample_declarations`. |
| `014_clearance` | 03 | `rights_holders.is_self`, immutable `rights_clearances` (current, stale, superseded), `clearance_reviews`, `rights_lock_subject()`, stale-marking triggers, `release_authorize()` and `release_assert_cleared()`. |
| `015_api_idempotency` | 03 | `api_idempotency` (RLS by tenant and user). |
| `016_rights_verifier` | 03 | Rights Verifier v1.0.0 (strict output schema, five read-only tool grants, agent set active). v0.1.0 stays as a non-current version. |
| `017_evidence_anchors` | 03 | Append-only `evidence_anchors` and the `evidence_anchor_candidates()` definer function. |
| `018_outbox` | 04 | `outbox_events` (dedupe key, lease, retry, dead state) with `outbox_claim/complete/fail` definer functions, and `notifications` (unique per event). |
| `019_release_authorization_lifecycle` | 04 | `release_authorizations` (immutable history) and `release_authorization_basis`; `releases.authorization_id`, `distribution_status`; new release states `suspended` and `remediation`; `release_remediations`; `release_commercial_operations`. Functions: live clearance check, commercial gate, request/complete operation, resolve remediation. Transition guard trigger. Invalidation triggers on clearance status and review. Backfill of existing authorized releases. |
| `020_rights_dependency_coverage` | 04 | Revision bumps for holder edits, new lyrics, new recording versions, newly verified media, re-pointed recordings, persona references and royalty allocations. Adverse originality findings stale the current clearance. |
| `021_production` | 04 | The production domain: `production_jobs`, `production_briefs`, `production_plans`, `lyric_versions`, `composition_specs`, `generation_requests`, `generation_attempts`, `generation_outputs`, `audio_stems`, `audio_analysis`, `mixing_sessions`, `mastering_jobs`, `quality_assessments`, `production_reviews`, `production_approvals`, `provider_usage_records`, `production_job_events`. Immutable numbered versions with content digests; honesty constraints (simulated, AI opinion, derived stems, non-destructive processing). |
| `022_production_rls` | 04 | Forced RLS and grants; `production_transitions` and the transition guard; plan-approval, generation-request, asset and open-job guards; `production_record_approval()`; permissions `production:read/write/approve`, `production_costs:read`. |
| `023_creative_agents` | 04 | Lyricist 1.0.0, Composer 1.0.0, Audio Producer 1.0.0 and Vocal Director 1.0.0 (new definition), all activated; A&R Director 1.1.0 (optional `productionBrief`); Rights Verifier 1.1.0 (production-job mode). Capabilities and read-only tool grants. |
| `024_production_spend` | 04 | `budget_reservations` belongs to an agent task OR a generation request (nullable run and task ids, production job and request ids, scope CHECK); plan-vs-job exposure cap trigger; `production_jobs.run_seq`. |
| `025_quality_reviewer` | 04 | Production Quality Reviewer 1.0.0 (new definition, active): document-based artistic opinion; `listenedToAudio` pinned to false; read-only tools. |

## Database roles

| Role | Used by | Attributes |
|---|---|---|
| `sonic` | migration runner only | Owner. A superuser locally. **Production:** NOSUPERUSER with BYPASSRLS (see ADR-0002). |
| `sonic_app` | API at runtime (`DATABASE_URL`) | LOGIN, NOSUPERUSER, NOBYPASSRLS, owns nothing; least-privilege grants. |

## RLS context contract

Every API transaction runs:

```sql
SELECT set_config('app.user_id', '<uuid>', true), set_config('app.tenant_id', '<uuid or empty>', true);
```

`DatabaseService.withContext()` does this for you. Don't open transactions any other way.
