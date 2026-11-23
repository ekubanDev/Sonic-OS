-- =============================================================================
-- 010_media_uploads — upload ledger for the quarantine → verify → register flow.
--
-- A client reporting "upload done" proves nothing. Each upload therefore has a
-- ledger row (what was PROMISED: size, sha256, mime) and a quarantined
-- media_asset_versions row. The server only marks the version 'verified' after
-- it has itself re-read the stored object and matched size, SHA-256 and the
-- sniffed content type. Rejected / expired uploads are terminal.
-- =============================================================================

CREATE TABLE media_uploads (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  asset_id         UUID NOT NULL,
  version_id       UUID NOT NULL,
  status           TEXT NOT NULL DEFAULT 'authorized' CHECK (status IN ('authorized', 'finalized', 'rejected', 'expired')),
  idempotency_key  TEXT CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  quarantine_key   TEXT NOT NULL,
  final_key        TEXT,
  expected_size    BIGINT NOT NULL CHECK (expected_size > 0),
  expected_sha256  BYTEA NOT NULL CHECK (octet_length(expected_sha256) = 32),
  declared_mime    TEXT NOT NULL,
  expires_at       TIMESTAMPTZ NOT NULL,
  finalized_at     TIMESTAMPTZ,
  rejection_reason TEXT CHECK (char_length(rejection_reason) <= 500),
  created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (version_id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (asset_id, tenant_id) REFERENCES media_assets(id, tenant_id),
  FOREIGN KEY (version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id),
  CONSTRAINT upload_quarantine_key_in_tenant CHECK (quarantine_key LIKE 'quarantine/t/' || tenant_id::text || '/%'),
  CONSTRAINT upload_final_key_in_tenant CHECK (final_key IS NULL OR final_key LIKE 'assets/t/' || tenant_id::text || '/%')
);
CREATE INDEX idx_media_uploads_open ON media_uploads (expires_at) WHERE status = 'authorized';

GRANT SELECT, INSERT ON media_uploads TO sonic_app;
GRANT UPDATE (status, final_key, finalized_at, rejection_reason) ON media_uploads TO sonic_app;
CREATE TRIGGER media_uploads_terminal BEFORE UPDATE ON media_uploads FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('finalized', 'rejected', 'expired');
ALTER TABLE media_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_uploads FORCE ROW LEVEL SECURITY;
CREATE POLICY media_uploads_tenant ON media_uploads FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- Cleanup job entry point: finds abandoned uploads across tenants. The worker
-- has no tenant context, and sonic_app must not get cross-tenant SELECT, so this
-- narrow definer function exposes only (id, tenant, key) of OPEN uploads whose
-- presigned URL expired more than an hour ago. Each is then handled under its
-- own tenant context.
CREATE FUNCTION media_list_abandoned_uploads(p_limit INT)
RETURNS TABLE (upload_id UUID, tenant_id UUID, quarantine_key TEXT)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT u.id, u.tenant_id, u.quarantine_key
    FROM media_uploads u
   WHERE u.status = 'authorized' AND u.expires_at < now() - interval '1 hour'
   ORDER BY u.expires_at
   LIMIT LEAST(GREATEST(p_limit, 1), 500)
$$;
REVOKE ALL ON FUNCTION media_list_abandoned_uploads(INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION media_list_abandoned_uploads(INT) TO sonic_app;
