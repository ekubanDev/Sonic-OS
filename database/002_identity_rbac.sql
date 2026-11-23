-- =============================================================================
-- 002_identity_rbac — Module 01.2: identity, tenancy, RBAC, token tables, audit.
-- Row-level security and runtime grants are applied separately in 003.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS citext;  -- case-insensitive email / slug uniqueness

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ---------------------------------------------------------------- tenants ---
ALTER TABLE tenants
  ADD COLUMN slug CITEXT,
  ADD COLUMN status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
UPDATE tenants SET slug = id::text WHERE slug IS NULL;  -- backfill any pre-existing rows
ALTER TABLE tenants
  ALTER COLUMN slug SET NOT NULL,
  ADD CONSTRAINT tenants_slug_key UNIQUE (slug),
  ADD CONSTRAINT tenants_slug_format CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$'),
  ADD CONSTRAINT tenants_status_check CHECK (status IN ('active', 'suspended')),
  ADD CONSTRAINT tenants_name_length CHECK (char_length(name) BETWEEN 1 AND 120);
CREATE TRIGGER tenants_updated_at BEFORE UPDATE ON tenants FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------------ users ---
-- Users are global identities; tenant access is granted through memberships.
CREATE TABLE users (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email               CITEXT NOT NULL UNIQUE CHECK (char_length(email) <= 254),
  display_name        TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
  password_hash       TEXT NOT NULL,                 -- Argon2id PHC string; never selectable by the app role
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  email_verified_at   TIMESTAMPTZ,
  password_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  failed_login_count  INT NOT NULL DEFAULT 0 CHECK (failed_login_count >= 0),
  locked_until        TIMESTAMPTZ,
  last_login_at       TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TRIGGER users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------ permissions ---
-- Global catalogue of permission keys, "<resource>:<action>". Seeded in 004.
CREATE TABLE permissions (
  key         TEXT PRIMARY KEY CHECK (key ~ '^[a-z_]+:[a-z_]+$'),
  description TEXT NOT NULL
);

-- ------------------------------------------------------------------ roles ---
-- tenant_id IS NULL  => system role shared by every tenant (immutable via app).
-- tenant_id NOT NULL => custom role owned by one tenant.
-- rank drives anti-escalation rules: an actor may only assign/manage roles
-- ranked strictly below their own (owners excepted). Owner = 100.
CREATE TABLE roles (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID REFERENCES tenants(id) ON DELETE CASCADE,
  key         TEXT NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{1,39}$'),
  name        TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  rank        INT NOT NULL CHECK (rank BETWEEN 1 AND 100),
  is_system   BOOLEAN GENERATED ALWAYS AS (tenant_id IS NULL) STORED,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT roles_tenant_key_unique UNIQUE NULLS NOT DISTINCT (tenant_id, key),
  CONSTRAINT roles_custom_rank_below_owner CHECK (tenant_id IS NULL OR rank < 100)
);
CREATE INDEX idx_roles_tenant ON roles(tenant_id);
CREATE TRIGGER roles_updated_at BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE role_permissions (
  role_id        UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  permission_key TEXT NOT NULL REFERENCES permissions(key) ON DELETE CASCADE,
  PRIMARY KEY (role_id, permission_key)
);

-- ------------------------------------------------------------ memberships ---
-- One role per (tenant, user). A single role keeps authorisation reasoning
-- simple; compose capabilities through custom roles rather than role stacking.
CREATE TABLE memberships (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id    UUID NOT NULL REFERENCES roles(id) ON DELETE RESTRICT,
  status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  invited_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id)
);
CREATE INDEX idx_memberships_user ON memberships(user_id);
CREATE INDEX idx_memberships_role ON memberships(role_id);
CREATE TRIGGER memberships_updated_at BEFORE UPDATE ON memberships FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------- refresh tokens ---
-- Opaque refresh tokens are stored only as SHA-256 digests. Every token
-- belongs to a "family" (one login session). Rotation marks the presented
-- token used_at and issues a child; presenting an already-used token signals
-- theft and revokes the whole family.
CREATE TABLE refresh_tokens (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id         UUID NOT NULL,
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id         UUID REFERENCES tenants(id) ON DELETE SET NULL,  -- active tenant for the session
  parent_id         UUID REFERENCES refresh_tokens(id) ON DELETE SET NULL,
  token_hash        BYTEA NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  expires_at        TIMESTAMPTZ NOT NULL,   -- sliding idle expiry
  family_expires_at TIMESTAMPTZ NOT NULL,   -- absolute session lifetime
  used_at           TIMESTAMPTZ,
  revoked_at        TIMESTAMPTZ,
  revoked_reason    TEXT,
  created_ip        INET,
  user_agent        TEXT CHECK (char_length(user_agent) <= 512),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_refresh_tokens_family ON refresh_tokens(family_id);
CREATE INDEX idx_refresh_tokens_user ON refresh_tokens(user_id);

-- ------------------------------------------------- one-time email tokens ---
CREATE TABLE email_verification_tokens (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  BYTEA NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  expires_at  TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_email_verification_user ON email_verification_tokens(user_id);

CREATE TABLE password_reset_tokens (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   BYTEA NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  expires_at   TIMESTAMPTZ NOT NULL,
  consumed_at  TIMESTAMPTZ,
  requested_ip INET,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_password_reset_user ON password_reset_tokens(user_id);

-- ------------------------------------------------------------ invitations ---
CREATE TABLE invitations (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email       CITEXT NOT NULL CHECK (char_length(email) <= 254),
  role_id     UUID NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  token_hash  BYTEA NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  invited_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  accepted_at TIMESTAMPTZ,
  accepted_by UUID REFERENCES users(id) ON DELETE SET NULL,
  revoked_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- At most one open invitation per (tenant, email).
CREATE UNIQUE INDEX uq_invitations_open ON invitations(tenant_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- ----------------------------------------------------------------- audit ---
-- Append-only (the app role receives no UPDATE/DELETE grant in 003).
CREATE TABLE audit_events (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id     UUID REFERENCES tenants(id) ON DELETE CASCADE,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  action        TEXT NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_.]+$'),
  target_type   TEXT,
  target_id     TEXT,
  ip            INET,
  user_agent    TEXT CHECK (char_length(user_agent) <= 512),
  metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_events_tenant_time ON audit_events(tenant_id, created_at DESC);
CREATE INDEX idx_audit_events_actor_time ON audit_events(actor_user_id, created_at DESC);

-- -------------------------------------------------------------- projects ---
-- Ownership column enables resource-level policies ("creators edit their own").
ALTER TABLE projects
  ADD COLUMN created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD CONSTRAINT projects_title_length CHECK (char_length(title) BETWEEN 1 AND 200),
  ADD CONSTRAINT projects_status_check CHECK (status IN ('draft', 'in_production', 'in_review', 'approved', 'archived'));
CREATE INDEX idx_projects_created_by ON projects(created_by);
CREATE TRIGGER projects_updated_at BEFORE UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------ integrity triggers ---
-- A membership / invitation may only reference a system role or a role owned
-- by the same tenant. Cannot be a plain FK because system roles have NULL tenant.
CREATE OR REPLACE FUNCTION enforce_role_belongs_to_tenant() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  role_tenant UUID;
BEGIN
  SELECT r.tenant_id INTO role_tenant FROM roles r WHERE r.id = NEW.role_id;
  IF NOT FOUND OR (role_tenant IS NOT NULL AND role_tenant <> NEW.tenant_id) THEN
    RAISE EXCEPTION 'role % is not available in tenant %', NEW.role_id, NEW.tenant_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER memberships_role_tenant BEFORE INSERT OR UPDATE OF role_id, tenant_id ON memberships
  FOR EACH ROW EXECUTE FUNCTION enforce_role_belongs_to_tenant();
CREATE TRIGGER invitations_role_tenant BEFORE INSERT OR UPDATE OF role_id, tenant_id ON invitations
  FOR EACH ROW EXECUTE FUNCTION enforce_role_belongs_to_tenant();
