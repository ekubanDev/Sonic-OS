-- =============================================================================
-- 017_evidence_anchors — external anchoring of evidence-chain head hashes.
--
-- The per-run / per-tenant hash chains (006, 011) detect edits and deletions, but
-- someone with FULL database control could edit history and recompute the whole
-- chain consistently. Anchoring closes that gap: periodically the chain's head hash
-- is written to an external, write-once (Object Lock) bucket. Rewriting history later
-- produces a different head hash at the same sequence number than the one anchored
-- outside the database, which verification detects.
--
-- Anchors hold hashes and identifiers only — never evidence content. Each anchor
-- records the previous anchor's hash, so the anchors form their own chain.
-- =============================================================================
CREATE TABLE evidence_anchors (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  chain_type         TEXT NOT NULL CHECK (chain_type IN ('workflow_events', 'agent_execution_logs', 'rights_evidence')),
  -- the run id for per-run chains; 'tenant' for the tenant-wide rights evidence chain
  chain_key          TEXT NOT NULL CHECK (char_length(chain_key) BETWEEN 1 AND 64),
  head_seq           BIGINT NOT NULL CHECK (head_seq >= 1),
  head_hash          BYTEA NOT NULL CHECK (octet_length(head_hash) = 32),
  prev_anchor_id     UUID,
  prev_anchor_sha256 BYTEA CHECK (prev_anchor_sha256 IS NULL OR octet_length(prev_anchor_sha256) = 32),
  anchor_sha256      BYTEA NOT NULL CHECK (octet_length(anchor_sha256) = 32),   -- hash of the anchor document as stored externally
  object_key         TEXT NOT NULL,
  object_version_id  TEXT,
  lock_mode          TEXT NOT NULL CHECK (lock_mode IN ('GOVERNANCE', 'COMPLIANCE')),
  retain_until       TIMESTAMPTZ NOT NULL,
  anchored_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, chain_type, chain_key, head_seq),
  CONSTRAINT anchor_key_in_tenant CHECK (object_key LIKE 'anchors/t/' || tenant_id::text || '/%')
);
CREATE INDEX idx_evidence_anchors_chain ON evidence_anchors (tenant_id, chain_type, chain_key, head_seq DESC);

GRANT SELECT, INSERT ON evidence_anchors TO sonic_app;   -- append-only
ALTER TABLE evidence_anchors ENABLE ROW LEVEL SECURITY;
ALTER TABLE evidence_anchors FORCE ROW LEVEL SECURITY;
CREATE POLICY evidence_anchors_tenant ON evidence_anchors FOR ALL
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

-- Worker entry point: chains whose current head has not been anchored yet. The worker has
-- no tenant context and sonic_app must not read across tenants, so this narrow definer
-- function returns only identifiers and the head hash. Per-run chains are anchored once the
-- run is TERMINAL (its chain is final); the tenant-wide rights chain whenever its head moves.
CREATE FUNCTION evidence_anchor_candidates(p_limit INT)
RETURNS TABLE (tenant_id UUID, chain_type TEXT, chain_key TEXT, head_seq BIGINT, head_hash BYTEA)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT * FROM (
    SELECT h.tenant_id, 'workflow_events'::text AS chain_type, h.run_id::text AS chain_key, h.seq AS head_seq, h.hash AS head_hash
      FROM (SELECT DISTINCT ON (e.run_id) e.tenant_id, e.run_id, e.seq, e.hash FROM workflow_events e
              JOIN agent_runs r ON r.id = e.run_id AND r.status IN ('completed', 'completed_with_errors', 'failed', 'cancelled')
             ORDER BY e.run_id, e.seq DESC) h
     WHERE NOT EXISTS (SELECT 1 FROM evidence_anchors a WHERE a.tenant_id = h.tenant_id AND a.chain_type = 'workflow_events' AND a.chain_key = h.run_id::text AND a.head_seq >= h.seq)
    UNION ALL
    SELECT h.tenant_id, 'agent_execution_logs', h.run_id::text, h.seq, h.hash
      FROM (SELECT DISTINCT ON (l.run_id) l.tenant_id, l.run_id, l.seq, l.hash FROM agent_execution_logs l
              JOIN agent_runs r ON r.id = l.run_id AND r.status IN ('completed', 'completed_with_errors', 'failed', 'cancelled')
             ORDER BY l.run_id, l.seq DESC) h
     WHERE NOT EXISTS (SELECT 1 FROM evidence_anchors a WHERE a.tenant_id = h.tenant_id AND a.chain_type = 'agent_execution_logs' AND a.chain_key = h.run_id::text AND a.head_seq >= h.seq)
    UNION ALL
    SELECT h.tenant_id, 'rights_evidence', 'tenant', h.seq, h.hash
      FROM (SELECT DISTINCT ON (e.tenant_id) e.tenant_id, e.seq, e.hash FROM evidence_records e ORDER BY e.tenant_id, e.seq DESC) h
     WHERE NOT EXISTS (SELECT 1 FROM evidence_anchors a WHERE a.tenant_id = h.tenant_id AND a.chain_type = 'rights_evidence' AND a.chain_key = 'tenant' AND a.head_seq >= h.seq)
  ) c LIMIT LEAST(GREATEST(p_limit, 1), 500)
$$;
REVOKE ALL ON FUNCTION evidence_anchor_candidates(INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION evidence_anchor_candidates(INT) TO sonic_app;
