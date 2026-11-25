-- =============================================================================
-- 019_release_authorization_lifecycle — Module 04, Step 0.
--
-- Problem fixed: release_authorize() checked clearances once. Afterwards a rights
-- change staled the clearance but the release stayed 'authorized', and nothing
-- recorded that its legal basis had gone.
--
-- Design:
--  * release_authorizations: immutable HISTORY of every authorization, with the exact
--    clearances (release_authorization_basis) it relied on. Never deleted.
--  * Invalidation: when a basis clearance stops being current (rights changed,
--    re-evaluated) or its approval is withdrawn, a trigger invalidates the
--    authorization IN THE SAME TRANSACTION as the cause and moves the release to
--    'suspended' (never distributed) or 'remediation' (commercial activity already
--    happened), and enqueues an outbox event.
--  * A stale authorization can never justify a commercial action: the commercial
--    gate requires status='authorized' AND an active authorization AND re-checks every
--    clearance live (defence in depth: it does not trust the invalidation trigger).
--  * Resuming needs a NEW clearance and a NEW human authorization.
--  * Nothing here distributes or licenses anything. release_commercial_operations is
--    the only door future distribution/licensing code may use; it is gate-protected.
--
-- Trust boundary: sonic_app can move a release only along the draft/review/archive
-- edges. Every other edge (authorized, suspended, remediation) is taken by the
-- SECURITY DEFINER functions below, enforced by a trigger.
-- =============================================================================

-- ------------------------------------------------------------ release columns --
ALTER TABLE releases ADD COLUMN authorization_id UUID;
ALTER TABLE releases ADD COLUMN distribution_status TEXT NOT NULL DEFAULT 'not_distributed'
  CHECK (distribution_status IN ('not_distributed', 'distributed', 'withdrawn'));
ALTER TABLE releases ADD COLUMN distributed_at TIMESTAMPTZ;
ALTER TABLE releases DROP CONSTRAINT releases_status_check;
ALTER TABLE releases ADD CONSTRAINT releases_status_check
  CHECK (status IN ('draft', 'in_review', 'authorized', 'suspended', 'remediation', 'archived'));

-- ----------------------------------------------------------------- history ------
CREATE TABLE release_authorizations (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  release_id               UUID NOT NULL,
  authorized_by            UUID REFERENCES users(id) ON DELETE SET NULL,
  authorized_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  status                   TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invalidated')),
  invalidated_at           TIMESTAMPTZ,
  invalidation_reason      TEXT CHECK (invalidation_reason IN ('rights_changed', 'clearance_superseded', 'approval_withdrawn', 'migration_unverified')),
  invalidated_clearance_id UUID,
  UNIQUE (id, tenant_id),
  FOREIGN KEY (release_id, tenant_id) REFERENCES releases(id, tenant_id),
  FOREIGN KEY (invalidated_clearance_id, tenant_id) REFERENCES rights_clearances(id, tenant_id),
  CHECK ((status = 'active') = (invalidated_at IS NULL AND invalidation_reason IS NULL))
);
CREATE UNIQUE INDEX uq_release_authorization_active ON release_authorizations (release_id) WHERE status = 'active';
CREATE INDEX idx_release_authorizations_release ON release_authorizations (release_id, authorized_at DESC);
-- Once invalidated, a record is frozen (history must not be rewritten).
CREATE TRIGGER release_authorizations_terminal BEFORE UPDATE ON release_authorizations FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('invalidated');

CREATE TABLE release_authorization_basis (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  authorization_id UUID NOT NULL,
  subject_id       UUID NOT NULL,
  clearance_id     UUID NOT NULL,
  subject_revision BIGINT NOT NULL,
  UNIQUE (authorization_id, clearance_id),
  FOREIGN KEY (authorization_id, tenant_id) REFERENCES release_authorizations(id, tenant_id),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id),
  FOREIGN KEY (clearance_id, tenant_id) REFERENCES rights_clearances(id, tenant_id)
);
CREATE INDEX idx_release_basis_clearance ON release_authorization_basis (clearance_id);

-- Remediation: a previously distributed/licensed release lost its legal basis.
CREATE TABLE release_remediations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  release_id       UUID NOT NULL,
  authorization_id UUID NOT NULL,
  reason           TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  opened_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at      TIMESTAMPTZ,
  resolved_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  resolution       TEXT CHECK (resolution IN ('reauthorized', 'withdrawn_downstream')),
  resolution_note  TEXT CHECK (char_length(resolution_note) <= 2000),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (release_id, tenant_id) REFERENCES releases(id, tenant_id),
  FOREIGN KEY (authorization_id, tenant_id) REFERENCES release_authorizations(id, tenant_id),
  CHECK ((status = 'open') = (resolved_at IS NULL AND resolution IS NULL))
);
CREATE UNIQUE INDEX uq_release_remediation_open ON release_remediations (release_id) WHERE status = 'open';
CREATE TRIGGER release_remediations_terminal BEFORE UPDATE ON release_remediations FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('resolved');

-- Ledger of commercial intents. Inserts only through release_request_commercial_operation().
CREATE TABLE release_commercial_operations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  release_id       UUID NOT NULL,
  authorization_id UUID NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('distribution', 'licensing')),
  status           TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'completed', 'blocked')),
  requested_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  requested_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at      TIMESTAMPTZ,
  blocked_reason   TEXT,
  UNIQUE (id, tenant_id),
  FOREIGN KEY (release_id, tenant_id) REFERENCES releases(id, tenant_id),
  FOREIGN KEY (authorization_id, tenant_id) REFERENCES release_authorizations(id, tenant_id)
);
CREATE INDEX idx_release_ops_release ON release_commercial_operations (release_id, requested_at DESC);
CREATE TRIGGER release_ops_terminal BEFORE UPDATE ON release_commercial_operations FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('completed', 'blocked');

ALTER TABLE releases ADD FOREIGN KEY (authorization_id, tenant_id) REFERENCES release_authorizations(id, tenant_id);

-- ------------------------------------------------------- backfill (existing data)
-- Releases authorized under the old rules get a history record. If every track and its
-- work still has a current clearance the authorization stays active; otherwise it is
-- recorded as invalidated and the release is suspended (honest: its basis is unproven).
DO $$
DECLARE
  r RECORD;
  v_auth UUID;
  v_missing BOOLEAN;
BEGIN
  FOR r IN SELECT id, tenant_id, authorized_by, authorized_at FROM releases WHERE status = 'authorized' LOOP
    v_auth := gen_random_uuid();
    INSERT INTO release_authorizations (id, tenant_id, release_id, authorized_by, authorized_at)
    VALUES (v_auth, r.tenant_id, r.id, r.authorized_by, COALESCE(r.authorized_at, now()));
    INSERT INTO release_authorization_basis (tenant_id, authorization_id, subject_id, clearance_id, subject_revision)
    SELECT DISTINCT r.tenant_id, v_auth, s.id, c.id, c.subject_revision
      FROM release_tracks rt
      JOIN recordings rec ON rec.id = rt.recording_id AND rec.tenant_id = rt.tenant_id
      JOIN rights_subjects s ON s.tenant_id = rt.tenant_id AND (s.recording_id = rec.id OR (rec.work_id IS NOT NULL AND s.work_id = rec.work_id))
      JOIN rights_clearances c ON c.subject_id = s.id AND c.status = 'current'
     WHERE rt.release_id = r.id;
    SELECT EXISTS (
      SELECT 1 FROM release_tracks rt JOIN recordings rec ON rec.id = rt.recording_id
       WHERE rt.release_id = r.id AND (
         NOT EXISTS (SELECT 1 FROM rights_subjects s JOIN rights_clearances c ON c.subject_id = s.id AND c.status = 'current' WHERE s.recording_id = rec.id)
         OR (rec.work_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM rights_subjects s JOIN rights_clearances c ON c.subject_id = s.id AND c.status = 'current' WHERE s.work_id = rec.work_id))
       )) INTO v_missing;
    -- A release with no tracks has nothing to prove its basis (release_authorize never allowed this).
    v_missing := v_missing OR NOT EXISTS (SELECT 1 FROM release_tracks rt WHERE rt.release_id = r.id);
    IF v_missing THEN
      UPDATE release_authorizations SET status = 'invalidated', invalidated_at = now(), invalidation_reason = 'migration_unverified' WHERE id = v_auth;
      UPDATE releases SET status = 'suspended', authorization_id = NULL WHERE id = r.id;
    ELSE
      UPDATE releases SET authorization_id = v_auth WHERE id = r.id;
    END IF;
  END LOOP;
END $$;

ALTER TABLE releases ADD CONSTRAINT releases_authorized_has_authorization
  CHECK (status <> 'authorized' OR authorization_id IS NOT NULL);

-- ------------------------------------------------------- permission + transitions
CREATE FUNCTION release_user_can(p_permission TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM memberships m JOIN tenants t ON t.id = m.tenant_id JOIN role_permissions rp ON rp.role_id = m.role_id
     WHERE m.user_id = app_current_user_id() AND m.tenant_id = app_current_tenant_id() AND m.status = 'active' AND t.status = 'active'
       AND rp.permission_key = p_permission)
$$;
REVOKE ALL ON FUNCTION release_user_can(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION release_user_can(TEXT) TO sonic_app;

-- sonic_app may only take the "editing" edges. All others belong to the definer functions
-- (which run as the table owner, so current_user is not sonic_app inside them).
CREATE FUNCTION enforce_release_transition() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF current_user = 'sonic_app' AND (OLD.status, NEW.status) NOT IN (
         ('draft', 'in_review'), ('in_review', 'draft'), ('draft', 'archived'), ('in_review', 'archived'), ('archived', 'draft'),
         ('suspended', 'in_review'), ('suspended', 'archived'), ('remediation', 'in_review')) THEN
      RAISE EXCEPTION 'a release cannot move from % to % through this path', OLD.status, NEW.status
        USING ERRCODE = 'check_violation', CONSTRAINT = 'release_transition_forbidden';
    END IF;
    IF NEW.status = 'authorized' AND NOT EXISTS (
         SELECT 1 FROM release_authorizations a WHERE a.id = NEW.authorization_id AND a.release_id = NEW.id AND a.tenant_id = NEW.tenant_id AND a.status = 'active') THEN
      RAISE EXCEPTION 'a release can only be authorized with an active authorization record'
        USING ERRCODE = 'check_violation', CONSTRAINT = 'release_transition_forbidden';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER releases_transition BEFORE UPDATE ON releases FOR EACH ROW EXECUTE FUNCTION enforce_release_transition();

-- -------------------------------------------------------------- clearance check --
-- One row: problem IS NULL when the item has a current, non-blocked, human-approved,
-- undisputed clearance. FOR SHARE on the clearance row serialises with a concurrent rights
-- change that would stale it (that change takes the row lock to flip its status).
CREATE FUNCTION release_clearance_problem(p_tenant UUID, p_column TEXT, p_entity UUID, p_label TEXT)
RETURNS TABLE (problem TEXT, subject_id UUID, clearance_id UUID, subject_revision BIGINT)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_subject UUID;
  c RECORD;
BEGIN
  EXECUTE format('SELECT s.id FROM rights_subjects s WHERE s.tenant_id = $1 AND s.%I = $2', p_column) INTO v_subject USING p_tenant, p_entity;
  IF v_subject IS NULL THEN
    RETURN QUERY SELECT format('"%s" has no rights record, so it has no clearance', p_label), NULL::UUID, NULL::UUID, NULL::BIGINT; RETURN;
  END IF;
  SELECT rc.id, rc.outcome, rc.subject_revision INTO c FROM rights_clearances rc WHERE rc.subject_id = v_subject AND rc.status = 'current' FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT format('"%s" has no current clearance (it was never evaluated, or rights data changed since)', p_label), v_subject, NULL::UUID, NULL::BIGINT; RETURN;
  END IF;
  IF c.outcome = 'BLOCKED' THEN
    RETURN QUERY SELECT format('"%s" is BLOCKED by the rights policy', p_label), v_subject, c.id, c.subject_revision; RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM rights_disputes d WHERE d.subject_id = v_subject AND d.status IN ('open', 'under_review')) THEN
    RETURN QUERY SELECT format('"%s" has an unresolved rights dispute', p_label), v_subject, c.id, c.subject_revision; RETURN;
  END IF;
  -- The LATEST human review of this clearance must be an approval.
  IF COALESCE((SELECT cr.decision FROM clearance_reviews cr WHERE cr.clearance_id = c.id ORDER BY cr.created_at DESC, cr.id DESC LIMIT 1), 'none') <> 'approve' THEN
    RETURN QUERY SELECT format('"%s" has no human approval of its current clearance', p_label), v_subject, c.id, c.subject_revision; RETURN;
  END IF;
  RETURN QUERY SELECT NULL::TEXT, v_subject, c.id, c.subject_revision;
END $$;

-- Kept for compatibility with 014 (same signature); now a thin wrapper.
CREATE OR REPLACE FUNCTION release_assert_cleared(p_tenant UUID, p_column TEXT, p_entity UUID, p_label TEXT) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  p RECORD;
BEGIN
  SELECT * INTO p FROM release_clearance_problem(p_tenant, p_column, p_entity, p_label);
  IF p.problem IS NOT NULL THEN
    RAISE EXCEPTION '%', p.problem USING ERRCODE = 'check_violation', CONSTRAINT = 'not_cleared';
  END IF;
END $$;
REVOKE ALL ON FUNCTION release_clearance_problem(UUID, TEXT, UUID, TEXT) FROM PUBLIC;

-- ------------------------------------------------------------------ authorize ---
-- Lock order (matters for deadlock-freedom): clearance rows (FOR SHARE) first, the release row
-- LAST. The rights-change path locks the clearance row first and the release row second.
CREATE OR REPLACE FUNCTION release_authorize(p_release UUID) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_user   UUID := app_current_user_id();
  v_tenant UUID := app_current_tenant_id();
  v_status TEXT;
  v_auth   UUID := gen_random_uuid();
  r RECORD;
  p RECORD;
  v_tracks INT := 0;
  v_basis  JSONB := '[]'::jsonb;
BEGIN
  IF v_user IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'release authorisation needs an authenticated user and workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NOT release_user_can('releases:authorize') THEN
    RAISE EXCEPTION 'releases:authorize is required' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT rel.status INTO v_status FROM releases rel WHERE rel.id = p_release AND rel.tenant_id = v_tenant;
  IF NOT FOUND THEN RAISE EXCEPTION 'release not found' USING ERRCODE = 'no_data_found'; END IF;
  IF v_status <> 'in_review' THEN
    RAISE EXCEPTION 'release is %, only releases in review can be authorised', v_status USING ERRCODE = 'check_violation', CONSTRAINT = 'release_not_in_review';
  END IF;

  FOR r IN
    SELECT rt.recording_id, rec.title, rec.work_id
      FROM release_tracks rt JOIN recordings rec ON rec.id = rt.recording_id AND rec.tenant_id = rt.tenant_id
     WHERE rt.release_id = p_release AND rt.tenant_id = v_tenant
  LOOP
    v_tracks := v_tracks + 1;
    -- the recording AND the composition it performs must each be cleared
    SELECT * INTO p FROM release_clearance_problem(v_tenant, 'recording_id', r.recording_id, r.title);
    IF p.problem IS NOT NULL THEN RAISE EXCEPTION '%', p.problem USING ERRCODE = 'check_violation', CONSTRAINT = 'not_cleared'; END IF;
    v_basis := v_basis || jsonb_build_object('s', p.subject_id, 'c', p.clearance_id, 'r', p.subject_revision);
    IF r.work_id IS NOT NULL THEN
      SELECT * INTO p FROM release_clearance_problem(v_tenant, 'work_id', r.work_id, r.title);
      IF p.problem IS NOT NULL THEN RAISE EXCEPTION '%', p.problem USING ERRCODE = 'check_violation', CONSTRAINT = 'not_cleared'; END IF;
      v_basis := v_basis || jsonb_build_object('s', p.subject_id, 'c', p.clearance_id, 'r', p.subject_revision);
    END IF;
  END LOOP;
  IF v_tracks = 0 THEN
    RAISE EXCEPTION 'a release needs at least one track' USING ERRCODE = 'check_violation', CONSTRAINT = 'release_has_no_tracks';
  END IF;

  -- Now take the release lock and re-check: nobody else may have authorized/changed it meanwhile.
  SELECT rel.status INTO v_status FROM releases rel WHERE rel.id = p_release AND rel.tenant_id = v_tenant FOR UPDATE;
  IF v_status <> 'in_review' THEN
    RAISE EXCEPTION 'release is %, only releases in review can be authorised', v_status USING ERRCODE = 'check_violation', CONSTRAINT = 'release_not_in_review';
  END IF;

  INSERT INTO release_authorizations (id, tenant_id, release_id, authorized_by) VALUES (v_auth, v_tenant, p_release, v_user);
  INSERT INTO release_authorization_basis (tenant_id, authorization_id, subject_id, clearance_id, subject_revision)
    SELECT DISTINCT v_tenant, v_auth, (b->>'s')::uuid, (b->>'c')::uuid, (b->>'r')::bigint FROM jsonb_array_elements(v_basis) b;
  UPDATE releases SET status = 'authorized', authorized_by = v_user, authorized_at = now(), authorization_id = v_auth WHERE id = p_release AND tenant_id = v_tenant;

  -- Re-authorization after remediation closes it. The history of how it was closed is kept.
  UPDATE release_remediations SET status = 'resolved', resolved_at = now(), resolved_by = v_user, resolution = 'reauthorized'
   WHERE release_id = p_release AND tenant_id = v_tenant AND status = 'open';

  INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, payload, dedupe_key)
  VALUES (v_tenant, 'release.authorized', 'release', p_release, jsonb_build_object('releaseId', p_release, 'authorizationId', v_auth), 'release.authorized:' || v_auth);
END $$;

-- ----------------------------------------------------------------- invalidation --
-- Called by the triggers below, with the row's own tenant (they can fire outside any user
-- context). Lock order: the clearance row is already locked by the statement that fired us;
-- we then lock the release.
CREATE FUNCTION release_invalidate_for_clearance(p_clearance UUID, p_reason TEXT) RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  a RECORD;
  v_rel RECORD;
  v_active BOOLEAN;
  v_new TEXT;
  n INT := 0;
BEGIN
  FOR a IN
    SELECT DISTINCT ra.id, ra.tenant_id, ra.release_id
      FROM release_authorizations ra JOIN release_authorization_basis b ON b.authorization_id = ra.id
     WHERE b.clearance_id = p_clearance AND ra.status = 'active' ORDER BY ra.id
  LOOP
    SELECT rel.title, rel.distribution_status INTO v_rel FROM releases rel WHERE rel.id = a.release_id FOR UPDATE;
    UPDATE release_authorizations SET status = 'invalidated', invalidated_at = now(), invalidation_reason = p_reason, invalidated_clearance_id = p_clearance
     WHERE id = a.id AND status = 'active';
    IF NOT FOUND THEN CONTINUE; END IF;
    n := n + 1;

    v_active := v_rel.distribution_status = 'distributed'
      OR EXISTS (SELECT 1 FROM release_commercial_operations o WHERE o.release_id = a.release_id AND o.status = 'completed');
    v_new := CASE WHEN v_active THEN 'remediation' ELSE 'suspended' END;
    UPDATE releases SET status = v_new, authorization_id = NULL WHERE id = a.release_id;
    -- Pending commercial intents can no longer proceed.
    UPDATE release_commercial_operations SET status = 'blocked', finished_at = now(), blocked_reason = 'authorization invalidated: ' || p_reason
     WHERE release_id = a.release_id AND status = 'requested';
    IF v_active THEN
      INSERT INTO release_remediations (tenant_id, release_id, authorization_id, reason) VALUES (a.tenant_id, a.release_id, a.id, p_reason) ON CONFLICT DO NOTHING;
    END IF;
    INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, payload, dedupe_key)
    VALUES (a.tenant_id, 'release.authorization_invalidated', 'release', a.release_id,
            jsonb_build_object('releaseId', a.release_id, 'title', v_rel.title, 'authorizationId', a.id, 'reason', p_reason, 'clearanceId', p_clearance, 'newStatus', v_new, 'remediation', v_active),
            'release.authorization_invalidated:' || a.id);
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION release_invalidate_for_clearance(UUID, TEXT) FROM PUBLIC;

-- SECURITY DEFINER: the trigger fires as the invoking role (sonic_app), which must not be able to call
-- release_invalidate_for_clearance directly.
CREATE FUNCTION clearance_left_current() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM release_invalidate_for_clearance(NEW.id, CASE NEW.status WHEN 'stale' THEN 'rights_changed' ELSE 'clearance_superseded' END);
  RETURN NEW;
END $$;
CREATE TRIGGER rights_clearances_invalidate_releases AFTER UPDATE OF status ON rights_clearances FOR EACH ROW
  WHEN (OLD.status = 'current' AND NEW.status <> 'current') EXECUTE FUNCTION clearance_left_current();

-- A human who rejects (or asks for more evidence on) a clearance after approving it withdraws the approval.
CREATE FUNCTION clearance_review_withdrawn() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  PERFORM release_invalidate_for_clearance(NEW.clearance_id, 'approval_withdrawn');
  RETURN NEW;
END $$;
CREATE TRIGGER clearance_reviews_invalidate_releases AFTER INSERT ON clearance_reviews FOR EACH ROW
  WHEN (NEW.decision <> 'approve') EXECUTE FUNCTION clearance_review_withdrawn();

-- ----------------------------------------------------------------- commercial gate
-- Reasons the release may NOT be used for a commercial action; empty = allowed.
-- Reads the release without locking (lock order: clearances before release).
CREATE FUNCTION release_commercial_gate_reasons(p_tenant UUID, p_release UUID) RETURNS TEXT[]
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_rel RECORD;
  r RECORD;
  p RECORD;
  v_reasons TEXT[] := ARRAY[]::TEXT[];
  v_tracks INT := 0;
BEGIN
  SELECT rel.status, rel.authorization_id INTO v_rel FROM releases rel WHERE rel.id = p_release AND rel.tenant_id = p_tenant;
  IF NOT FOUND THEN RAISE EXCEPTION 'release not found' USING ERRCODE = 'no_data_found'; END IF;
  IF v_rel.status <> 'authorized' THEN v_reasons := v_reasons || format('release is %s, not authorized', v_rel.status); END IF;
  IF NOT EXISTS (SELECT 1 FROM release_authorizations a WHERE a.id = v_rel.authorization_id AND a.status = 'active') THEN
    v_reasons := v_reasons || 'release has no active authorization'::text;
  END IF;
  IF EXISTS (SELECT 1 FROM release_remediations x WHERE x.release_id = p_release AND x.status = 'open') THEN
    v_reasons := v_reasons || 'release has an open remediation'::text;
  END IF;
  -- Defence in depth: re-check every clearance NOW instead of trusting the invalidation trigger.
  FOR r IN SELECT rt.recording_id, rec.title, rec.work_id FROM release_tracks rt JOIN recordings rec ON rec.id = rt.recording_id AND rec.tenant_id = rt.tenant_id
            WHERE rt.release_id = p_release AND rt.tenant_id = p_tenant LOOP
    v_tracks := v_tracks + 1;
    SELECT * INTO p FROM release_clearance_problem(p_tenant, 'recording_id', r.recording_id, r.title);
    IF p.problem IS NOT NULL THEN v_reasons := v_reasons || p.problem; END IF;
    IF r.work_id IS NOT NULL THEN
      SELECT * INTO p FROM release_clearance_problem(p_tenant, 'work_id', r.work_id, r.title);
      IF p.problem IS NOT NULL THEN v_reasons := v_reasons || p.problem; END IF;
    END IF;
  END LOOP;
  IF v_tracks = 0 THEN v_reasons := v_reasons || 'release has no tracks'::text; END IF;
  RETURN v_reasons;
END $$;
REVOKE ALL ON FUNCTION release_commercial_gate_reasons(UUID, UUID) FROM PUBLIC;

-- Read-only check for UI/API (a dry run of the gate). Tenant-scoped.
CREATE FUNCTION release_commercial_gate(p_release UUID) RETURNS TABLE (allowed BOOLEAN, reasons TEXT[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v TEXT[];
BEGIN
  IF app_current_tenant_id() IS NULL THEN RAISE EXCEPTION 'workspace required' USING ERRCODE = 'insufficient_privilege'; END IF;
  v := release_commercial_gate_reasons(app_current_tenant_id(), p_release);
  RETURN QUERY SELECT COALESCE(array_length(v, 1), 0) = 0, v;
END $$;

-- The ONLY door to a commercial operation. Nothing in the product calls it yet (no distribution or
-- licensing module exists); it is here so that module must go through the gate.
CREATE FUNCTION release_request_commercial_operation(p_release UUID, p_kind TEXT) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_tenant UUID := app_current_tenant_id();
  v_reasons TEXT[];
  v_auth UUID;
  v_id UUID;
BEGIN
  IF app_current_user_id() IS NULL OR v_tenant IS NULL THEN RAISE EXCEPTION 'authenticated user and workspace required' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NOT release_user_can('releases:authorize') THEN RAISE EXCEPTION 'releases:authorize is required' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF p_kind NOT IN ('distribution', 'licensing') THEN RAISE EXCEPTION 'unknown operation kind' USING ERRCODE = 'check_violation'; END IF;
  v_reasons := release_commercial_gate_reasons(v_tenant, p_release);
  IF COALESCE(array_length(v_reasons, 1), 0) > 0 THEN
    RAISE EXCEPTION 'commercial operation blocked: %', array_to_string(v_reasons, '; ') USING ERRCODE = 'check_violation', CONSTRAINT = 'commercial_gate_blocked';
  END IF;
  SELECT rel.authorization_id INTO v_auth FROM releases rel WHERE rel.id = p_release AND rel.tenant_id = v_tenant AND rel.status = 'authorized' FOR UPDATE;
  IF v_auth IS NULL THEN RAISE EXCEPTION 'commercial operation blocked: release changed state' USING ERRCODE = 'check_violation', CONSTRAINT = 'commercial_gate_blocked'; END IF;
  INSERT INTO release_commercial_operations (tenant_id, release_id, authorization_id, kind, requested_by)
  VALUES (v_tenant, p_release, v_auth, p_kind, app_current_user_id()) RETURNING id INTO v_id;
  RETURN v_id;
END $$;

-- Completion re-runs the gate: rights may have changed between request and execution.
-- Returns 'completed' or 'blocked' (never throws for a block, so the 'blocked' record commits).
CREATE FUNCTION release_complete_commercial_operation(p_operation UUID) RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_tenant UUID := app_current_tenant_id();
  o RECORD;
  v_reasons TEXT[];
BEGIN
  IF app_current_user_id() IS NULL OR v_tenant IS NULL THEN RAISE EXCEPTION 'authenticated user and workspace required' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NOT release_user_can('releases:authorize') THEN RAISE EXCEPTION 'releases:authorize is required' USING ERRCODE = 'insufficient_privilege'; END IF;
  SELECT * INTO o FROM release_commercial_operations x WHERE x.id = p_operation AND x.tenant_id = v_tenant;
  IF NOT FOUND THEN RAISE EXCEPTION 'operation not found' USING ERRCODE = 'no_data_found'; END IF;
  IF o.status <> 'requested' THEN RETURN o.status; END IF;
  v_reasons := release_commercial_gate_reasons(v_tenant, o.release_id);
  IF COALESCE(array_length(v_reasons, 1), 0) = 0 AND NOT EXISTS (
       SELECT 1 FROM releases rel WHERE rel.id = o.release_id AND rel.authorization_id = o.authorization_id AND rel.status = 'authorized') THEN
    v_reasons := ARRAY['the authorization this operation was requested under is no longer the active one'];
  END IF;
  IF COALESCE(array_length(v_reasons, 1), 0) > 0 THEN
    UPDATE release_commercial_operations SET status = 'blocked', finished_at = now(), blocked_reason = left(array_to_string(v_reasons, '; '), 1000) WHERE id = p_operation AND status = 'requested';
    RETURN 'blocked';
  END IF;
  UPDATE release_commercial_operations SET status = 'completed', finished_at = now() WHERE id = p_operation AND status = 'requested';
  IF o.kind = 'distribution' THEN
    UPDATE releases SET distribution_status = 'distributed', distributed_at = COALESCE(distributed_at, now()) WHERE id = o.release_id;
  END IF;
  RETURN 'completed';
END $$;

-- Human attestation that a previously distributed release was withdrawn downstream.
-- The release returns to 'suspended' and needs a new clearance + authorization to resume.
CREATE FUNCTION release_resolve_remediation(p_remediation UUID, p_note TEXT) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_tenant UUID := app_current_tenant_id();
  v_user UUID := app_current_user_id();
  x RECORD;
BEGIN
  IF v_user IS NULL OR v_tenant IS NULL THEN RAISE EXCEPTION 'authenticated user and workspace required' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NOT release_user_can('releases:authorize') THEN RAISE EXCEPTION 'releases:authorize is required' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF p_note IS NULL OR char_length(btrim(p_note)) < 10 THEN
    RAISE EXCEPTION 'a note (at least 10 characters) describing the downstream withdrawal is required' USING ERRCODE = 'check_violation', CONSTRAINT = 'remediation_note_required';
  END IF;
  SELECT * INTO x FROM release_remediations r WHERE r.id = p_remediation AND r.tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'remediation not found' USING ERRCODE = 'no_data_found'; END IF;
  IF x.status <> 'open' THEN RAISE EXCEPTION 'remediation is already resolved' USING ERRCODE = 'check_violation', CONSTRAINT = 'remediation_not_open'; END IF;
  UPDATE release_remediations SET status = 'resolved', resolved_at = now(), resolved_by = v_user, resolution = 'withdrawn_downstream', resolution_note = btrim(p_note) WHERE id = p_remediation;
  UPDATE releases SET status = 'suspended', distribution_status = 'withdrawn' WHERE id = x.release_id AND tenant_id = v_tenant AND status IN ('remediation', 'in_review');
  INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, payload, dedupe_key)
  VALUES (v_tenant, 'release.remediation_resolved', 'release', x.release_id, jsonb_build_object('releaseId', x.release_id, 'remediationId', p_remediation), 'release.remediation_resolved:' || p_remediation);
END $$;

-- Trigger functions run when the trigger fires; the application role needs no EXECUTE on them.
REVOKE ALL ON FUNCTION clearance_left_current(), clearance_review_withdrawn() FROM PUBLIC;
REVOKE ALL ON FUNCTION release_commercial_gate(UUID), release_request_commercial_operation(UUID, TEXT), release_complete_commercial_operation(UUID),
  release_resolve_remediation(UUID, TEXT), enforce_release_transition() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION release_commercial_gate(UUID), release_request_commercial_operation(UUID, TEXT), release_complete_commercial_operation(UUID),
  release_resolve_remediation(UUID, TEXT) TO sonic_app;

-- ---------------------------------------------------------------- grants / RLS ---
GRANT SELECT ON release_authorizations, release_authorization_basis, release_remediations, release_commercial_operations TO sonic_app;
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['release_authorizations', 'release_authorization_basis', 'release_remediations', 'release_commercial_operations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())', t || '_tenant', t);
  END LOOP;
END $$;
