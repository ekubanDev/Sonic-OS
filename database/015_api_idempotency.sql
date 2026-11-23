-- =============================================================================
-- 015_api_idempotency — generic replay protection for mutating API calls.
-- Keyed by (tenant, user, Idempotency-Key). The request hash binds a key to ONE
-- request: reusing a key with a different body is a conflict, never a replay.
-- Rows older than 24h are treated as expired.
-- =============================================================================
CREATE TABLE api_idempotency (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_.:-]{8,200}$'),
  request_hash    BYTEA NOT NULL CHECK (octet_length(request_hash) = 32),
  status          TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'completed')),
  response_status INT,
  response_body   JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, idempotency_key)
);
GRANT SELECT, INSERT, DELETE ON api_idempotency TO sonic_app;
GRANT UPDATE (status, response_status, response_body) ON api_idempotency TO sonic_app;
ALTER TABLE api_idempotency ENABLE ROW LEVEL SECURITY;
ALTER TABLE api_idempotency FORCE ROW LEVEL SECURITY;
CREATE POLICY api_idempotency_tenant ON api_idempotency FOR ALL
  USING (tenant_id = app_current_tenant_id() AND user_id = app_current_user_id())
  WITH CHECK (tenant_id = app_current_tenant_id() AND user_id = app_current_user_id());
