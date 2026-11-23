-- =============================================================================
-- 003_rls_app_role — least-privileged runtime role, row-level security and the
-- narrow SECURITY DEFINER entry points used before a user is authenticated.
--
-- Security model
-- --------------
--  * The API connects as `sonic_app`: NOSUPERUSER, NOBYPASSRLS, owns nothing.
--    RLS therefore always applies to it (the owner `sonic` runs migrations only).
--  * Every request transaction sets two transaction-local GUCs:
--        SET LOCAL app.user_id   = '<authenticated user uuid>'
--        SET LOCAL app.tenant_id = '<active tenant uuid>'
--    Policies compare rows against these. If a GUC is unset, the helper returns
--    NULL and comparisons fail closed (no rows visible, no rows writable).
--  * Before authentication there is no user context, so a handful of
--    SECURITY DEFINER functions resolve an identity from an email or a token
--    hash and return only the minimum columns. All subsequent reads/writes
--    happen under RLS with app.user_id set to the resolved user.
--  * users.password_hash is never granted to sonic_app for SELECT; only the
--    login lookup function can read it.
--
-- The app role's password is NOT set here; the migration runner assigns it
-- from APP_DB_PASSWORD so no credential is ever committed.
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sonic_app') THEN
    CREATE ROLE sonic_app NOLOGIN;
  END IF;
END $$;
-- Re-assert attributes even if the role pre-existed with different ones.
ALTER ROLE sonic_app NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO sonic_app;

-- --------------------------------------------------------- context helpers ---
CREATE OR REPLACE FUNCTION app_current_user_id() RETURNS UUID
LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION app_current_tenant_id() RETURNS UUID
LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

-- ---------------------------------------------------------- table grants ---
-- Column-level grants keep sensitive or immutable columns out of reach.
GRANT SELECT ON tenants TO sonic_app;
GRANT UPDATE (name) ON tenants TO sonic_app;

GRANT SELECT (id, email, display_name, status, email_verified_at, password_changed_at,
              failed_login_count, locked_until, last_login_at, created_at, updated_at) ON users TO sonic_app;
GRANT UPDATE (display_name, password_hash, password_changed_at, email_verified_at,
              failed_login_count, locked_until, last_login_at) ON users TO sonic_app;

GRANT SELECT ON permissions TO sonic_app;
GRANT SELECT, INSERT, DELETE ON roles TO sonic_app;
GRANT UPDATE (name, description, rank) ON roles TO sonic_app;
GRANT SELECT, INSERT, DELETE ON role_permissions TO sonic_app;

GRANT SELECT, INSERT, DELETE ON memberships TO sonic_app;
GRANT UPDATE (role_id, status) ON memberships TO sonic_app;

GRANT SELECT, INSERT ON refresh_tokens TO sonic_app;
GRANT UPDATE (used_at, revoked_at, revoked_reason) ON refresh_tokens TO sonic_app;

GRANT SELECT, INSERT ON email_verification_tokens, password_reset_tokens TO sonic_app;
GRANT UPDATE (consumed_at) ON email_verification_tokens, password_reset_tokens TO sonic_app;

GRANT SELECT, INSERT ON invitations TO sonic_app;
GRANT UPDATE (accepted_at, accepted_by, revoked_at) ON invitations TO sonic_app;

GRANT SELECT, INSERT ON audit_events TO sonic_app;   -- append-only

GRANT SELECT, INSERT, DELETE ON projects TO sonic_app;
GRANT UPDATE (title, status) ON projects TO sonic_app;

-- ------------------------------------------------------- RLS: enablement ---
ALTER TABLE tenants                   ENABLE ROW LEVEL SECURITY;
ALTER TABLE users                     ENABLE ROW LEVEL SECURITY;
ALTER TABLE roles                     ENABLE ROW LEVEL SECURITY;
ALTER TABLE role_permissions          ENABLE ROW LEVEL SECURITY;
ALTER TABLE memberships               ENABLE ROW LEVEL SECURITY;
ALTER TABLE refresh_tokens            ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_verification_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE password_reset_tokens     ENABLE ROW LEVEL SECURITY;
ALTER TABLE invitations               ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_events              ENABLE ROW LEVEL SECURITY;
-- projects already has RLS enabled + forced by 001.

-- --------------------------------------------------------- RLS: policies ---
-- tenants: visible if it is the active tenant or the user holds an active membership.
CREATE POLICY tenants_select ON tenants FOR SELECT USING (
  id = app_current_tenant_id()
  OR EXISTS (SELECT 1 FROM memberships m
             WHERE m.tenant_id = tenants.id AND m.user_id = app_current_user_id() AND m.status = 'active'));
CREATE POLICY tenants_update ON tenants FOR UPDATE
  USING (id = app_current_tenant_id()) WITH CHECK (id = app_current_tenant_id());

-- users: yourself, or co-members of the active tenant (for member listings).
CREATE POLICY users_select ON users FOR SELECT USING (
  id = app_current_user_id()
  OR EXISTS (SELECT 1 FROM memberships m
             WHERE m.user_id = users.id AND m.tenant_id = app_current_tenant_id()));
CREATE POLICY users_update_self ON users FOR UPDATE
  USING (id = app_current_user_id()) WITH CHECK (id = app_current_user_id());

-- roles: system roles are readable by all; custom roles only inside their tenant.
CREATE POLICY roles_select ON roles FOR SELECT
  USING (tenant_id IS NULL OR tenant_id = app_current_tenant_id());
CREATE POLICY roles_insert ON roles FOR INSERT WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY roles_update ON roles FOR UPDATE
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY roles_delete ON roles FOR DELETE USING (tenant_id = app_current_tenant_id());

-- role_permissions: follow role visibility; writes only on the tenant's own custom roles.
CREATE POLICY role_permissions_select ON role_permissions FOR SELECT
  USING (EXISTS (SELECT 1 FROM roles r WHERE r.id = role_permissions.role_id));
CREATE POLICY role_permissions_insert ON role_permissions FOR INSERT
  WITH CHECK (EXISTS (SELECT 1 FROM roles r WHERE r.id = role_permissions.role_id AND r.tenant_id = app_current_tenant_id()));
CREATE POLICY role_permissions_delete ON role_permissions FOR DELETE
  USING (EXISTS (SELECT 1 FROM roles r WHERE r.id = role_permissions.role_id AND r.tenant_id = app_current_tenant_id()));

-- memberships: a user can always see their own memberships (to list/switch
-- tenants); everything else is confined to the active tenant.
CREATE POLICY memberships_select ON memberships FOR SELECT
  USING (tenant_id = app_current_tenant_id() OR user_id = app_current_user_id());
CREATE POLICY memberships_insert ON memberships FOR INSERT WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY memberships_update ON memberships FOR UPDATE
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY memberships_delete ON memberships FOR DELETE USING (tenant_id = app_current_tenant_id());

-- Per-user secrets: only ever the current user's own rows.
CREATE POLICY refresh_tokens_owner ON refresh_tokens FOR ALL
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());
CREATE POLICY email_verification_owner ON email_verification_tokens FOR ALL
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());
CREATE POLICY password_reset_owner ON password_reset_tokens FOR ALL
  USING (user_id = app_current_user_id()) WITH CHECK (user_id = app_current_user_id());

CREATE POLICY invitations_tenant ON invitations FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- audit: tenant events readable within the tenant; tenant-less (account)
-- events readable only by their actor. Inserts cannot target another tenant.
CREATE POLICY audit_select ON audit_events FOR SELECT USING (
  tenant_id = app_current_tenant_id()
  OR (tenant_id IS NULL AND actor_user_id = app_current_user_id()));
CREATE POLICY audit_insert ON audit_events FOR INSERT
  WITH CHECK (tenant_id IS NULL OR tenant_id = app_current_tenant_id());

-- ============================================= SECURITY DEFINER functions ===
-- Rules for every function below:
--  * fixed search_path (pg_temp last) to prevent object-shadowing attacks;
--  * EXECUTE revoked from PUBLIC and granted only to sonic_app;
--  * return the minimum data needed; never accept free-form SQL.

-- Login: the only code path that can read a password hash.
CREATE FUNCTION auth_lookup_login(p_email CITEXT)
RETURNS TABLE (user_id UUID, password_hash TEXT, status TEXT, email_verified BOOLEAN, locked_until TIMESTAMPTZ)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT u.id, u.password_hash, u.status, u.email_verified_at IS NOT NULL, u.locked_until
  FROM users u WHERE u.email = p_email
$$;

-- Forgot-password / resend-verification / invitation matching.
CREATE FUNCTION auth_lookup_user_by_email(p_email CITEXT)
RETURNS TABLE (user_id UUID, display_name TEXT, status TEXT, email_verified BOOLEAN)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT u.id, u.display_name, u.status, u.email_verified_at IS NOT NULL
  FROM users u WHERE u.email = p_email
$$;

-- Registration. Returns NULL (instead of raising) when the email is taken so
-- the caller can respond identically in both cases (anti-enumeration).
CREATE FUNCTION auth_register_user(p_email CITEXT, p_display_name TEXT, p_password_hash TEXT, p_email_verified BOOLEAN)
RETURNS UUID
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  INSERT INTO users (email, display_name, password_hash, email_verified_at)
  VALUES (p_email, p_display_name, p_password_hash, CASE WHEN p_email_verified THEN now() END)
  ON CONFLICT (email) DO NOTHING
  RETURNING id
$$;

-- Tenant creation needs to insert the tenant and its first owner membership
-- before any membership exists to satisfy RLS. The owner is always the
-- current app.user_id, so a caller cannot create tenants on someone's behalf.
CREATE FUNCTION auth_create_tenant(p_name TEXT, p_slug CITEXT)
RETURNS UUID
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_user   UUID := app_current_user_id();
  v_owner  UUID;
  v_tenant UUID;
BEGIN
  IF v_user IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE id = v_user AND status = 'active') THEN
    RAISE EXCEPTION 'an active app.user_id is required to create a tenant' USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT id INTO STRICT v_owner FROM roles WHERE tenant_id IS NULL AND key = 'owner';
  INSERT INTO tenants (name, slug) VALUES (p_name, p_slug) RETURNING id INTO v_tenant;
  INSERT INTO memberships (tenant_id, user_id, role_id) VALUES (v_tenant, v_user, v_owner);
  RETURN v_tenant;
END $$;

-- Token resolvers: map a token digest to its owning user (or invitation).
-- Validity checks (expiry, consumed, revoked) happen afterwards under RLS.
CREATE FUNCTION auth_resolve_refresh_token(p_hash BYTEA)
RETURNS TABLE (token_id UUID, user_id UUID)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT t.id, t.user_id FROM refresh_tokens t WHERE t.token_hash = p_hash
$$;

CREATE FUNCTION auth_resolve_email_verification_token(p_hash BYTEA)
RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT t.user_id FROM email_verification_tokens t WHERE t.token_hash = p_hash
$$;

CREATE FUNCTION auth_resolve_password_reset_token(p_hash BYTEA)
RETURNS UUID
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT t.user_id FROM password_reset_tokens t WHERE t.token_hash = p_hash
$$;

CREATE FUNCTION auth_resolve_invitation(p_hash BYTEA)
RETURNS TABLE (invitation_id UUID, tenant_id UUID, tenant_name TEXT, email CITEXT, role_id UUID, role_name TEXT,
               expires_at TIMESTAMPTZ, accepted_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT i.id, i.tenant_id, t.name, i.email, i.role_id, r.name, i.expires_at, i.accepted_at, i.revoked_at
  FROM invitations i
  JOIN tenants t ON t.id = i.tenant_id
  JOIN roles r ON r.id = i.role_id
  WHERE i.token_hash = p_hash
$$;

REVOKE ALL ON FUNCTION
  auth_lookup_login(CITEXT),
  auth_lookup_user_by_email(CITEXT),
  auth_register_user(CITEXT, TEXT, TEXT, BOOLEAN),
  auth_create_tenant(TEXT, CITEXT),
  auth_resolve_refresh_token(BYTEA),
  auth_resolve_email_verification_token(BYTEA),
  auth_resolve_password_reset_token(BYTEA),
  auth_resolve_invitation(BYTEA)
FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  auth_lookup_login(CITEXT),
  auth_lookup_user_by_email(CITEXT),
  auth_register_user(CITEXT, TEXT, TEXT, BOOLEAN),
  auth_create_tenant(TEXT, CITEXT),
  auth_resolve_refresh_token(BYTEA),
  auth_resolve_email_verification_token(BYTEA),
  auth_resolve_password_reset_token(BYTEA),
  auth_resolve_invitation(BYTEA)
TO sonic_app;

-- ------------------------------------------------ last-owner protection ---
-- Database-level backstop: a tenant can never lose its last active owner,
-- whatever the application code does. Runs as definer so it sees all owner
-- memberships of the tenant regardless of the caller's RLS context, and locks
-- them to serialise concurrent demotions.
CREATE FUNCTION enforce_tenant_keeps_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_owner UUID;
BEGIN
  SELECT id INTO v_owner FROM roles WHERE tenant_id IS NULL AND key = 'owner';
  -- Only an *active owner* row leaving that state matters.
  IF OLD.role_id IS DISTINCT FROM v_owner OR OLD.status <> 'active' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.role_id = v_owner AND NEW.status = 'active' THEN
    RETURN NEW;
  END IF;
  -- Whole tenant being deleted (FK cascade): nothing to protect.
  IF NOT EXISTS (SELECT 1 FROM tenants WHERE id = OLD.tenant_id) THEN
    RETURN OLD;
  END IF;
  PERFORM 1 FROM memberships
   WHERE tenant_id = OLD.tenant_id AND role_id = v_owner AND status = 'active' AND id <> OLD.id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tenant % must keep at least one active owner', OLD.tenant_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'tenant_requires_owner';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION enforce_tenant_keeps_owner() FROM PUBLIC;

CREATE TRIGGER memberships_keep_owner BEFORE UPDATE OF role_id, status OR DELETE ON memberships
  FOR EACH ROW EXECUTE FUNCTION enforce_tenant_keeps_owner();
