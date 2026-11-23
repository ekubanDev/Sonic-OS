# ADR-0001: Plain SQL migrations and `pg` instead of an ORM

- **Status:** Accepted (Module 01.2)
- **Context:** Tenant isolation relies on PostgreSQL row-level security (RLS), and RLS only works if every request runs `SET LOCAL app.user_id/app.tenant_id` inside its own transaction. The schema also uses `SECURITY DEFINER` functions, column-level grants, triggers and a non-owner runtime role. ORMs and their migration generators handle these poorly or hide them.
- **Decision:**
  - Keep the existing numbered `database/NNN_name.sql` convention.
  - Add a small runner (`apps/api/src/database/migrator.ts`) that runs each file in its own transaction, takes an advisory lock, and records SHA-256 checksums in `schema_migrations`. Editing a migration after it has run is an error.
  - Application code reaches the database only through `DatabaseService.withContext(ctx, fn)`, which sets the RLS context and wraps the work in a transaction.
- **Consequences:**
  - ✅ Security-relevant SQL is explicit and easy to review, and the RLS context can't be forgotten.
  - ✅ No ORM dependency.
  - ❌ Row types are written by hand (`tx.one<Row>(...)`). Revisit typed query builders (Kysely, pgTyped) once the schema grows.
  - ❌ No automatic down-migrations. Fix forward with a new migration.
