-- =============================================================================
-- 014_clearance — rights clearance decisions, human review and guarded release
-- authorisation.
--
--  * rights_clearances are immutable engine decisions: outcome, policy version,
--    the findings with the evidence they cite, and the subject's rights_revision
--    at evaluation time. Any later change to that subject's rights data marks the
--    clearance 'stale' (by trigger, via rights_touch_subject) — invalidated, not
--    silently trusted.
--  * clearance_reviews are HUMAN decisions about a clearance. A review can never
--    approve a BLOCKED clearance, and only a 'current' clearance can be reviewed.
--  * release_authorize() is the only path to releases.status = 'authorized'. It
--    re-verifies, inside the database, that the caller holds releases:authorize and
--    that every recording (and its work) has a current, human-approved,
--    non-blocked clearance. An agent or API bug cannot skip this.
-- =============================================================================

-- The tenant's own legal entity: rights it holds need no inbound grant.
ALTER TABLE rights_holders ADD COLUMN is_self BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX uq_rights_holders_self ON rights_holders (tenant_id) WHERE is_self;
GRANT UPDATE (is_self) ON rights_holders TO sonic_app;

CREATE TABLE rights_clearances (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL,
  subject_id           UUID NOT NULL,
  -- {"uses":[...],"territories":[...],"from":"YYYY-MM-DD","to":null|"YYYY-MM-DD","commercial":true}
  intended_use         JSONB NOT NULL,
  outcome              TEXT NOT NULL CHECK (outcome IN ('ELIGIBLE', 'NEEDS_REVIEW', 'BLOCKED')),
  policy_version       TEXT NOT NULL CHECK (char_length(policy_version) BETWEEN 1 AND 100),
  subject_revision     BIGINT NOT NULL,
  -- sha256 of the canonical evidence snapshot the decision was computed from.
  evidence_fingerprint BYTEA NOT NULL CHECK (octet_length(evidence_fingerprint) = 32),
  findings             JSONB NOT NULL,
  explanation          TEXT NOT NULL CHECK (char_length(explanation) <= 10000),
  recommended_by       TEXT NOT NULL DEFAULT 'policy_engine' CHECK (recommended_by IN ('policy_engine')),
  status               TEXT NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'stale', 'superseded')),
  computed_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id)
);
CREATE INDEX idx_clearances_subject ON rights_clearances (subject_id, created_at DESC);
-- One current clearance per subject.
CREATE UNIQUE INDEX uq_clearance_current ON rights_clearances (subject_id) WHERE status = 'current';
CREATE TRIGGER rights_clearances_terminal BEFORE UPDATE ON rights_clearances FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('stale', 'superseded');

-- Locks a subject against concurrent rights changes for the rest of the caller's
-- transaction and returns its current revision. SELECT ... FOR SHARE needs UPDATE
-- privilege, which the runtime role must not have on rights_subjects, so this
-- narrow definer function does it (tenant-checked, returns NULL for foreign rows).
CREATE FUNCTION rights_lock_subject(p_subject UUID) RETURNS BIGINT
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT rights_revision FROM rights_subjects WHERE id = p_subject AND tenant_id = app_current_tenant_id() FOR SHARE
$$;
REVOKE ALL ON FUNCTION rights_lock_subject(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION rights_lock_subject(UUID) TO sonic_app;

-- A clearance may only be stored against the revision it was actually computed
-- from. FOR SHARE also blocks a concurrent rights change until this commits, so
-- a decision can never claim to cover data that changed underneath it.
CREATE FUNCTION enforce_clearance_revision_current() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_rev BIGINT;
BEGIN
  SELECT rights_revision INTO v_rev FROM rights_subjects WHERE id = NEW.subject_id AND tenant_id = NEW.tenant_id FOR SHARE;
  IF v_rev IS DISTINCT FROM NEW.subject_revision THEN
    RAISE EXCEPTION 'rights data changed during evaluation (computed at revision %, now %); re-evaluate', NEW.subject_revision, v_rev
      USING ERRCODE = 'serialization_failure', CONSTRAINT = 'clearance_revision_changed';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION enforce_clearance_revision_current() FROM PUBLIC;
CREATE TRIGGER rights_clearances_revision BEFORE INSERT ON rights_clearances FOR EACH ROW EXECUTE FUNCTION enforce_clearance_revision_current();

CREATE TABLE clearance_reviews (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL,
  clearance_id UUID NOT NULL,
  decision     TEXT NOT NULL CHECK (decision IN ('approve', 'reject', 'request_evidence')),
  comment      TEXT CHECK (char_length(comment) <= 2000),
  reviewed_by  UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (clearance_id, tenant_id) REFERENCES rights_clearances(id, tenant_id),
  CHECK (decision = 'approve' OR comment IS NOT NULL)   -- rejecting / asking for more needs a reason
);
CREATE INDEX idx_clearance_reviews_clearance ON clearance_reviews (clearance_id, created_at DESC);

CREATE FUNCTION enforce_review_rules() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  c RECORD;
BEGIN
  SELECT status, outcome INTO c FROM rights_clearances WHERE id = NEW.clearance_id AND tenant_id = NEW.tenant_id;
  IF NOT FOUND OR c.status <> 'current' THEN
    RAISE EXCEPTION 'only a current clearance can be reviewed (this one is %)', COALESCE(c.status, 'missing')
      USING ERRCODE = 'check_violation', CONSTRAINT = 'clearance_not_current';
  END IF;
  IF NEW.decision = 'approve' AND c.outcome = 'BLOCKED' THEN
    RAISE EXCEPTION 'a BLOCKED clearance cannot be approved; resolve the blocking findings and re-evaluate'
      USING ERRCODE = 'check_violation', CONSTRAINT = 'cannot_approve_blocked';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION enforce_review_rules() FROM PUBLIC;
CREATE TRIGGER clearance_reviews_rules BEFORE INSERT ON clearance_reviews FOR EACH ROW EXECUTE FUNCTION enforce_review_rules();

-- --------------------------------------------------- invalidation on change ---
-- Replaces the 011 helpers: a revision bump now also invalidates the subject's
-- current clearance. (CREATE OR REPLACE keeps every existing trigger wired.)
CREATE OR REPLACE FUNCTION rights_touch_subject(p_subject UUID) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  WITH bumped AS (
    UPDATE rights_subjects SET rights_revision = rights_revision + 1 WHERE id = p_subject RETURNING id)
  UPDATE rights_clearances c SET status = 'stale' WHERE c.subject_id IN (SELECT id FROM bumped) AND c.status = 'current'
$$;

CREATE OR REPLACE FUNCTION rights_touch_holder(p_holder UUID) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT rights_touch_subject(s.id) FROM (
    SELECT subject_id AS id FROM creative_contributions WHERE holder_id = p_holder
    UNION SELECT subject_id FROM ownership_claims WHERE holder_id = p_holder
    UNION SELECT subject_id FROM rights_grants WHERE licensor_holder_id = p_holder OR licensee_holder_id = p_holder
  ) s
$$;

-- --------------------------------------------------- release authorisation ---
CREATE FUNCTION release_authorize(p_release UUID) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_user   UUID := app_current_user_id();
  v_tenant UUID := app_current_tenant_id();
  v_status TEXT;
  r RECORD;
  v_tracks INT := 0;
BEGIN
  IF v_user IS NULL OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'release authorisation needs an authenticated user and workspace' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- Independent permission check inside the database (does not trust the caller).
  IF NOT EXISTS (
       SELECT 1 FROM memberships m JOIN tenants t ON t.id = m.tenant_id JOIN role_permissions rp ON rp.role_id = m.role_id
        WHERE m.user_id = v_user AND m.tenant_id = v_tenant AND m.status = 'active' AND t.status = 'active'
          AND rp.permission_key = 'releases:authorize') THEN
    RAISE EXCEPTION 'releases:authorize is required' USING ERRCODE = 'insufficient_privilege';
  END IF;

  SELECT status INTO v_status FROM releases WHERE id = p_release AND tenant_id = v_tenant FOR UPDATE;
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
    PERFORM release_assert_cleared(v_tenant, 'recording_id', r.recording_id, r.title);
    IF r.work_id IS NOT NULL THEN PERFORM release_assert_cleared(v_tenant, 'work_id', r.work_id, r.title); END IF;
  END LOOP;
  IF v_tracks = 0 THEN
    RAISE EXCEPTION 'a release needs at least one track' USING ERRCODE = 'check_violation', CONSTRAINT = 'release_has_no_tracks';
  END IF;

  UPDATE releases SET status = 'authorized', authorized_by = v_user, authorized_at = now() WHERE id = p_release AND tenant_id = v_tenant;
END $$;

CREATE FUNCTION release_assert_cleared(p_tenant UUID, p_column TEXT, p_entity UUID, p_label TEXT) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_subject UUID;
  c RECORD;
BEGIN
  EXECUTE format('SELECT id FROM rights_subjects WHERE tenant_id = $1 AND %I = $2', p_column) INTO v_subject USING p_tenant, p_entity;
  IF v_subject IS NULL THEN
    RAISE EXCEPTION '"%" has no rights record, so it has no clearance', p_label USING ERRCODE = 'check_violation', CONSTRAINT = 'not_cleared';
  END IF;
  SELECT id, outcome INTO c FROM rights_clearances WHERE subject_id = v_subject AND status = 'current';
  IF NOT FOUND THEN
    RAISE EXCEPTION '"%" has no current clearance (it was never evaluated, or rights data changed since)', p_label USING ERRCODE = 'check_violation', CONSTRAINT = 'not_cleared';
  END IF;
  IF c.outcome = 'BLOCKED' THEN
    RAISE EXCEPTION '"%" is BLOCKED by the rights policy', p_label USING ERRCODE = 'check_violation', CONSTRAINT = 'not_cleared';
  END IF;
  -- The LATEST human review of this clearance must be an approval.
  IF COALESCE((SELECT decision FROM clearance_reviews WHERE clearance_id = c.id ORDER BY created_at DESC, id DESC LIMIT 1), 'none') <> 'approve' THEN
    RAISE EXCEPTION '"%" has no human approval of its current clearance', p_label USING ERRCODE = 'check_violation', CONSTRAINT = 'not_cleared';
  END IF;
END $$;
REVOKE ALL ON FUNCTION release_authorize(UUID), release_assert_cleared(UUID, TEXT, UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION release_authorize(UUID) TO sonic_app;   -- the helper stays internal

-- ------------------------------------------------------------- grants / RLS ---
GRANT SELECT, INSERT ON rights_clearances, clearance_reviews TO sonic_app;
GRANT UPDATE (status) ON rights_clearances TO sonic_app;   -- current -> superseded when re-evaluated
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['rights_clearances', 'clearance_reviews'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())',
      t || '_tenant', t);
  END LOOP;
END $$;
