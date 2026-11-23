# ADR-0002: Tenant isolation with PostgreSQL RLS and a least-privileged app role

- **Status:** Accepted (Module 01.2)
- **Context:** A missing `WHERE tenant_id = …` would leak one label's catalogue, finances or rights data to another. Application-level filtering alone is one bug away from that leak. The scaffold's only database role (`sonic`) was a superuser with `BYPASSRLS`, so the existing RLS policy did nothing.
- **Decision:**
  - The API connects as **`sonic_app`**: not a superuser, no `BYPASSRLS`, owns no objects. `sonic` (the owner) is used only by the migration runner.
  - Every tenant-scoped table has RLS policies comparing rows to `app_current_tenant_id()` and `app_current_user_id()`. These read transaction-local settings, so values can't leak across pooled connections. An unset setting fails closed: no rows.
  - Per-user secret tables (refresh, verification and reset tokens) are keyed on the **user**, not the tenant. Even a spoofed tenant context can't read another user's tokens.
  - **Column-level grants:** `sonic_app` can't `SELECT users.password_hash` or update immutable columns such as `email`, `slug` and `tenant_id`.
  - Flows that run before a user is known (login lookup, token-hash resolution, registration, tenant creation) use narrow `SECURITY DEFINER` functions. Each has a fixed `search_path` and EXECUTE granted only to `sonic_app`, and returns minimal columns. Everything after that runs under RLS as the resolved user.
  - A trigger (`enforce_tenant_keeps_owner`) guarantees a tenant always keeps at least one active owner.
- **Consequences:**
  - ✅ Tenant isolation holds even when application code is wrong. This is proven by `test/rls.int-spec.ts`, which runs as `sonic_app`.
  - ✅ Cross-tenant IDs return 404, not 403, so they don't reveal that a record exists.
  - ❌ `SELECT … FOR UPDATE` also applies UPDATE policies, so lock only after you've checked visibility (see `RolesService.loadCustom`).
  - ⚠️ **Production:** the migration owner must not be a superuser but needs `BYPASSRLS`, so the definer functions keep working. New tables (002+) don't use `FORCE ROW LEVEL SECURITY` for the same reason.
