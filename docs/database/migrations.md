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
5. Keep `PERMISSIONS` in `apps/api/src/modules/rbac/permissions.ts` in sync with any permission seed. A unit test catches drift.

## Migration log

| Id | Module | Summary |
|---|---|---|
| `001_foundation` | 01 | `tenants`, `projects`, `projects` RLS policy (pre-existing) |
| `002_identity_rbac` | 01.2 | `citext`; `tenants` gains `slug`, `status`, `updated_at`. New tables: `users`, `permissions`, `roles`, `role_permissions`, `memberships`, `refresh_tokens`, `email_verification_tokens`, `password_reset_tokens`, `invitations`, `audit_events`. `projects` gains `created_by`, `updated_at` and checks. Triggers: `updated_at` maintenance, role-belongs-to-tenant. |
| `003_rls_app_role` | 01.2 | `sonic_app` role (NOSUPERUSER, NOBYPASSRLS). Context helpers. Column-level grants. RLS policies on all tables. Eight `SECURITY DEFINER` entry points for pre-auth flows. Last-owner trigger. |
| `004_seed_rbac` | 01.2 | 16 permissions; system roles owner/admin/manager/creator/viewer with their permission sets. |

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
