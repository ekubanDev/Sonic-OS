-- =============================================================================
-- 022_production_rls — Module 04: RLS, grants, the production state machine, guards, permissions.
--
-- State machine (ADR-0014). Allowed edges live in production_transitions (data, not code) and a
-- trigger enforces them for EVERY writer, including a buggy or compromised application:
--
--   draft -> planned -> approved -> generating -> processing -> quality_review
--         -> rights_review -> human_review -> completed
--   any non-terminal state -> cancelled;  most -> failed;  review stages -> needs_revision
--   needs_revision -> planned (only with a NEW plan version) | cancelled
--   completed, failed, cancelled are terminal.
--
-- Gates (all enforced here): approved needs a HUMAN plan approval; generation requests need an
-- approved plan, must stay within its maximum exposure and its provider, and persona/cloned voices
-- need a valid consent record; completed needs a HUMAN final approval and a rights review.
-- =============================================================================

CREATE TABLE production_transitions (
  from_status TEXT NOT NULL,
  to_status   TEXT NOT NULL,
  PRIMARY KEY (from_status, to_status)
);
INSERT INTO production_transitions (from_status, to_status) VALUES
  ('draft', 'planned'), ('draft', 'cancelled'), ('draft', 'failed'),
  ('planned', 'approved'), ('planned', 'needs_revision'), ('planned', 'cancelled'), ('planned', 'failed'),
  ('approved', 'generating'), ('approved', 'needs_revision'), ('approved', 'cancelled'), ('approved', 'failed'),
  ('generating', 'processing'), ('generating', 'failed'), ('generating', 'cancelled'),
  ('processing', 'quality_review'), ('processing', 'failed'), ('processing', 'cancelled'),
  ('quality_review', 'rights_review'), ('quality_review', 'needs_revision'), ('quality_review', 'failed'), ('quality_review', 'cancelled'),
  ('rights_review', 'human_review'), ('rights_review', 'needs_revision'), ('rights_review', 'failed'), ('rights_review', 'cancelled'),
  ('human_review', 'completed'), ('human_review', 'needs_revision'), ('human_review', 'failed'), ('human_review', 'cancelled'),
  ('needs_revision', 'planned'), ('needs_revision', 'cancelled');
GRANT SELECT ON production_transitions TO sonic_app;

-- -------------------------------------------------------- job: insert + transitions ---
CREATE FUNCTION production_job_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status <> 'draft' OR NEW.current_plan_id IS NOT NULL THEN
    RAISE EXCEPTION 'a production job starts as an empty draft' USING ERRCODE = 'check_violation', CONSTRAINT = 'production_transition_forbidden';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_jobs_insert_guard BEFORE INSERT ON production_jobs FOR EACH ROW EXECUTE FUNCTION production_job_insert_guard();

-- Is there a human approval of THIS plan, and (for unbounded plans) an explicit exposure acknowledgement?
CREATE FUNCTION production_plan_approved(p_tenant UUID, p_job UUID, p_plan UUID) RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM production_approvals a JOIN production_plans p ON p.id = a.plan_id AND p.tenant_id = a.tenant_id
     WHERE a.tenant_id = p_tenant AND a.job_id = p_job AND a.plan_id = p_plan AND a.kind = 'plan' AND a.decision = 'approved'
       AND (p.exposure_class = 'bounded' OR a.acknowledged_unbounded))
$$;
REVOKE ALL ON FUNCTION production_plan_approved(UUID, UUID, UUID) FROM PUBLIC;

CREATE FUNCTION production_job_transition_guard() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_entered TIMESTAMPTZ;
BEGIN
  -- The plan can change only on the way INTO 'planned' (a new version after revision), never behind an approval.
  IF NEW.current_plan_id IS DISTINCT FROM OLD.current_plan_id AND NOT (NEW.status = 'planned' AND OLD.status IN ('draft', 'needs_revision')) THEN
    RAISE EXCEPTION 'the plan of a job can only change when it is (re)planned' USING ERRCODE = 'check_violation', CONSTRAINT = 'production_transition_forbidden';
  END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;

  IF NOT EXISTS (SELECT 1 FROM production_transitions t WHERE t.from_status = OLD.status AND t.to_status = NEW.status) THEN
    RAISE EXCEPTION 'a production job cannot move from % to %', OLD.status, NEW.status USING ERRCODE = 'check_violation', CONSTRAINT = 'production_transition_forbidden';
  END IF;

  IF NEW.status = 'planned' THEN
    IF NEW.current_plan_id IS NULL OR NEW.current_plan_id IS NOT DISTINCT FROM OLD.current_plan_id THEN
      RAISE EXCEPTION 'planning needs a (new) plan version' USING ERRCODE = 'check_violation', CONSTRAINT = 'production_plan_required';
    END IF;
  ELSIF NEW.status IN ('approved', 'generating') THEN
    IF NOT production_plan_approved(NEW.tenant_id, NEW.id, NEW.current_plan_id) THEN
      RAISE EXCEPTION 'the current plan has no human approval (and unbounded exposure needs explicit acknowledgement)' USING ERRCODE = 'check_violation', CONSTRAINT = 'production_approval_required';
    END IF;
  ELSIF NEW.status = 'rights_review' THEN
    IF NOT EXISTS (SELECT 1 FROM generation_outputs o WHERE o.job_id = NEW.id AND o.tenant_id = NEW.tenant_id) THEN
      RAISE EXCEPTION 'there are no generated outputs to review' USING ERRCODE = 'check_violation', CONSTRAINT = 'production_outputs_required';
    END IF;
  ELSIF NEW.status = 'human_review' THEN
    SELECT max(e.created_at) INTO v_entered FROM production_job_events e WHERE e.job_id = NEW.id AND e.to_status = 'rights_review';
    IF NOT EXISTS (SELECT 1 FROM production_reviews r WHERE r.job_id = NEW.id AND r.tenant_id = NEW.tenant_id AND r.review_kind = 'rights' AND r.created_at >= v_entered) THEN
      RAISE EXCEPTION 'a rights review is required before human review' USING ERRCODE = 'check_violation', CONSTRAINT = 'production_rights_review_required';
    END IF;
  ELSIF NEW.status = 'completed' THEN
    SELECT max(e.created_at) INTO v_entered FROM production_job_events e WHERE e.job_id = NEW.id AND e.to_status = 'human_review';
    -- The LATEST human final decision after entering human review must be an approval.
    IF COALESCE((SELECT a.decision FROM production_approvals a WHERE a.job_id = NEW.id AND a.tenant_id = NEW.tenant_id AND a.kind = 'final' AND a.decided_at >= v_entered
                  ORDER BY a.decided_at DESC, a.id DESC LIMIT 1), 'none') <> 'approved' THEN
      RAISE EXCEPTION 'completion needs a human final approval' USING ERRCODE = 'check_violation', CONSTRAINT = 'production_approval_required';
    END IF;
    NEW.completed_at := COALESCE(NEW.completed_at, now());
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_jobs_transition BEFORE UPDATE ON production_jobs FOR EACH ROW EXECUTE FUNCTION production_job_transition_guard();
CREATE TRIGGER production_jobs_terminal BEFORE UPDATE ON production_jobs FOR EACH ROW EXECUTE FUNCTION forbid_terminal_state_change('completed', 'failed', 'cancelled');

-- Append-only transition log, written by trigger (the application role cannot write or edit it).
CREATE FUNCTION production_job_log_transition() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  INSERT INTO production_job_events (tenant_id, job_id, from_status, to_status, actor_user_id, reason)
  VALUES (NEW.tenant_id, NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status, app_current_user_id(), NEW.status_reason);
  RETURN NEW;
END $$;
CREATE TRIGGER production_jobs_log_insert AFTER INSERT ON production_jobs FOR EACH ROW EXECUTE FUNCTION production_job_log_transition();
CREATE TRIGGER production_jobs_log_update AFTER UPDATE OF status ON production_jobs FOR EACH ROW WHEN (OLD.status <> NEW.status) EXECUTE FUNCTION production_job_log_transition();

-- ---------------------------------------------------------- child-table guards ---
-- Creative records cannot be added to a finished job.
CREATE FUNCTION production_job_open_guard() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_status TEXT;
BEGIN
  SELECT j.status INTO v_status FROM production_jobs j WHERE j.id = NEW.job_id AND j.tenant_id = NEW.tenant_id;
  IF v_status IN ('completed', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'production job is %, so it cannot be changed', v_status USING ERRCODE = 'check_violation', CONSTRAINT = 'terminal_state_immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER production_briefs_open BEFORE INSERT ON production_briefs FOR EACH ROW EXECUTE FUNCTION production_job_open_guard();
CREATE TRIGGER production_plans_open BEFORE INSERT ON production_plans FOR EACH ROW EXECUTE FUNCTION production_job_open_guard();
CREATE TRIGGER lyric_versions_open BEFORE INSERT ON lyric_versions FOR EACH ROW EXECUTE FUNCTION production_job_open_guard();
CREATE TRIGGER composition_specs_open BEFORE INSERT ON composition_specs FOR EACH ROW EXECUTE FUNCTION production_job_open_guard();
CREATE TRIGGER mixing_sessions_open BEFORE INSERT ON mixing_sessions FOR EACH ROW EXECUTE FUNCTION production_job_open_guard();
CREATE TRIGGER mastering_jobs_open BEFORE INSERT ON mastering_jobs FOR EACH ROW EXECUTE FUNCTION production_job_open_guard();
CREATE TRIGGER production_reviews_open BEFORE INSERT ON production_reviews FOR EACH ROW EXECUTE FUNCTION production_job_open_guard();

-- A generation request is the point where money can be spent, so it is the most guarded insert.
CREATE FUNCTION generation_request_guard() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  j RECORD;
  pl RECORD;
  c RECORD;
  v_committed BIGINT;
BEGIN
  SELECT status, current_plan_id INTO j FROM production_jobs WHERE id = NEW.job_id AND tenant_id = NEW.tenant_id;
  IF j.status NOT IN ('approved', 'generating') THEN
    RAISE EXCEPTION 'generation needs an approved job (it is %)', j.status USING ERRCODE = 'check_violation', CONSTRAINT = 'production_approval_required';
  END IF;
  IF NEW.plan_id IS DISTINCT FROM j.current_plan_id OR NOT production_plan_approved(NEW.tenant_id, NEW.job_id, NEW.plan_id) THEN
    RAISE EXCEPTION 'generation must follow the job''s current, human-approved plan' USING ERRCODE = 'check_violation', CONSTRAINT = 'production_approval_required';
  END IF;
  SELECT provider_key, model_key, simulated, max_exposure_micros, provider_limits INTO pl FROM production_plans WHERE id = NEW.plan_id AND tenant_id = NEW.tenant_id;
  -- Same provider and model as approved (or a failover the plan explicitly named), and the same real/simulated nature.
  IF NEW.simulated IS DISTINCT FROM pl.simulated THEN
    RAISE EXCEPTION 'a plan approved as % cannot run as %', CASE WHEN pl.simulated THEN 'simulated' ELSE 'real' END, CASE WHEN NEW.simulated THEN 'simulated' ELSE 'real' END
      USING ERRCODE = 'check_violation', CONSTRAINT = 'request_matches_plan';
  END IF;
  IF NOT ((NEW.provider_key = pl.provider_key AND NEW.model_key = pl.model_key) OR (pl.provider_limits -> 'failover') ? NEW.provider_key) THEN
    RAISE EXCEPTION 'provider/model differs from the approved plan' USING ERRCODE = 'check_violation', CONSTRAINT = 'request_matches_plan';
  END IF;
  -- The sum of ALL requests under a plan (including failed ones: they may have been charged) cannot exceed what was approved.
  SELECT COALESCE(sum(r.estimated_cost_micros), 0) INTO v_committed FROM generation_requests r WHERE r.plan_id = NEW.plan_id AND r.tenant_id = NEW.tenant_id AND r.status <> 'cancelled';
  IF v_committed + NEW.estimated_cost_micros > pl.max_exposure_micros THEN
    RAISE EXCEPTION 'requests would exceed the plan''s approved maximum exposure' USING ERRCODE = 'check_violation', CONSTRAINT = 'plan_exposure_exceeded';
  END IF;
  -- Persona and cloned voices need a valid, unrevoked consent that permits AI synthesis.
  IF NEW.voice_identity_mode IN ('persona_voice', 'cloned_voice') THEN
    SELECT status, consent_kind, ai_synthesis_permitted, valid_from, valid_to INTO c FROM consent_records WHERE id = NEW.voice_consent_id AND tenant_id = NEW.tenant_id;
    IF NOT FOUND OR c.status <> 'active' OR c.consent_kind <> 'voice' OR NOT c.ai_synthesis_permitted
       OR c.valid_from > current_date OR (c.valid_to IS NOT NULL AND c.valid_to < current_date) THEN
      RAISE EXCEPTION 'a persona or cloned voice needs an active voice consent that permits AI synthesis' USING ERRCODE = 'check_violation', CONSTRAINT = 'voice_consent_invalid';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generation_requests_guard BEFORE INSERT ON generation_requests FOR EACH ROW EXECUTE FUNCTION generation_request_guard();

-- Files referenced by production records must be VERIFIED assets (server-checked size, hash and type),
-- and a processed result can never be the very version it was processed from.
CREATE FUNCTION production_asset_guard() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_id UUID := (to_jsonb(NEW) ->> TG_ARGV[0])::uuid;
BEGIN
  IF v_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM media_asset_versions v WHERE v.id = v_id AND v.tenant_id = NEW.tenant_id AND v.status = 'verified') THEN
    RAISE EXCEPTION 'media asset version % is not verified', v_id USING ERRCODE = 'check_violation', CONSTRAINT = 'asset_not_verified';
  END IF;
  -- Nested on purpose: NEW.source_output_id exists only on mixing_sessions and must not be planned for other tables.
  IF TG_TABLE_NAME = 'mixing_sessions' AND v_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM generation_outputs o WHERE o.id = NEW.source_output_id AND o.tenant_id = NEW.tenant_id AND o.media_asset_version_id = v_id) THEN
      RAISE EXCEPTION 'a mix cannot overwrite the original provider output' USING ERRCODE = 'check_violation', CONSTRAINT = 'mastering_not_destructive';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generation_outputs_asset BEFORE INSERT ON generation_outputs FOR EACH ROW EXECUTE FUNCTION production_asset_guard('media_asset_version_id');
CREATE TRIGGER audio_stems_asset BEFORE INSERT ON audio_stems FOR EACH ROW EXECUTE FUNCTION production_asset_guard('media_asset_version_id');
CREATE TRIGGER audio_analysis_asset BEFORE INSERT ON audio_analysis FOR EACH ROW EXECUTE FUNCTION production_asset_guard('media_asset_version_id');
CREATE TRIGGER mixing_sessions_asset BEFORE INSERT OR UPDATE OF result_asset_version_id ON mixing_sessions FOR EACH ROW EXECUTE FUNCTION production_asset_guard('result_asset_version_id');
CREATE TRIGGER mastering_jobs_asset BEFORE INSERT OR UPDATE OF result_asset_version_id ON mastering_jobs FOR EACH ROW EXECUTE FUNCTION production_asset_guard('result_asset_version_id');

-- Selecting an output is a decision on a job that is still open.
CREATE FUNCTION generation_output_select_guard() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_status TEXT;
BEGIN
  SELECT j.status INTO v_status FROM production_jobs j WHERE j.id = NEW.job_id AND j.tenant_id = NEW.tenant_id;
  IF v_status IN ('completed', 'failed', 'cancelled') THEN
    RAISE EXCEPTION 'production job is %, so its selection is frozen', v_status USING ERRCODE = 'check_violation', CONSTRAINT = 'terminal_state_immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER generation_outputs_select BEFORE UPDATE ON generation_outputs FOR EACH ROW EXECUTE FUNCTION generation_output_select_guard();

-- ------------------------------------------------------------ human decisions ---
-- The ONLY way to record a production approval. Re-checks, inside the database, that the caller holds
-- production:approve, that the job is at the right stage, that the plan is the current one, that the
-- requester is not approving their own job (owners excepted, so single-owner workspaces work), and that
-- unbounded provider exposure is explicitly accepted.
CREATE FUNCTION production_record_approval(p_job UUID, p_kind TEXT, p_decision TEXT, p_comment TEXT, p_ack_unbounded BOOLEAN) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_user UUID := app_current_user_id();
  v_tenant UUID := app_current_tenant_id();
  j RECORD;
  pl RECORD;
  v_role TEXT;
  v_id UUID;
BEGIN
  IF v_user IS NULL OR v_tenant IS NULL THEN RAISE EXCEPTION 'authenticated user and workspace required' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NOT release_user_can('production:approve') THEN RAISE EXCEPTION 'production:approve is required' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF p_kind NOT IN ('plan', 'final') OR p_decision NOT IN ('approved', 'rejected') THEN RAISE EXCEPTION 'invalid approval' USING ERRCODE = 'check_violation'; END IF;

  SELECT * INTO j FROM production_jobs x WHERE x.id = p_job AND x.tenant_id = v_tenant FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'production job not found' USING ERRCODE = 'no_data_found'; END IF;
  IF (p_kind = 'plan' AND j.status <> 'planned') OR (p_kind = 'final' AND j.status <> 'human_review') THEN
    RAISE EXCEPTION 'a % decision is not possible while the job is %', p_kind, j.status USING ERRCODE = 'check_violation', CONSTRAINT = 'production_wrong_stage';
  END IF;

  SELECT r.key INTO v_role FROM memberships m JOIN roles r ON r.id = m.role_id WHERE m.user_id = v_user AND m.tenant_id = v_tenant AND m.status = 'active';
  IF j.created_by = v_user AND COALESCE(v_role, '') <> 'owner' THEN
    RAISE EXCEPTION 'someone else must decide on a job you started' USING ERRCODE = 'check_violation', CONSTRAINT = 'production_separation_of_duties';
  END IF;

  IF p_kind = 'plan' THEN
    SELECT exposure_class INTO pl FROM production_plans WHERE id = j.current_plan_id AND tenant_id = v_tenant;
    IF p_decision = 'approved' AND pl.exposure_class = 'unbounded_by_provider' AND NOT COALESCE(p_ack_unbounded, false) THEN
      RAISE EXCEPTION 'this plan''s provider cannot cap spending; approving it requires explicitly accepting that exposure' USING ERRCODE = 'check_violation', CONSTRAINT = 'unbounded_exposure_not_acknowledged';
    END IF;
  END IF;

  INSERT INTO production_approvals (tenant_id, job_id, plan_id, kind, decision, comment, acknowledged_unbounded, decided_by)
  VALUES (v_tenant, p_job, CASE WHEN p_kind = 'plan' THEN j.current_plan_id END, p_kind, p_decision, NULLIF(btrim(p_comment), ''), COALESCE(p_ack_unbounded, false), v_user)
  RETURNING id INTO v_id;
  RETURN v_id;
END $$;
REVOKE ALL ON FUNCTION production_record_approval(UUID, TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION production_record_approval(UUID, TEXT, TEXT, TEXT, BOOLEAN) TO sonic_app;
REVOKE ALL ON FUNCTION production_job_transition_guard(), production_job_log_transition(), production_job_open_guard(), generation_request_guard(),
  production_asset_guard(), generation_output_select_guard() FROM PUBLIC;

-- ------------------------------------------------------------- grants & RLS ---
GRANT SELECT, INSERT ON production_jobs TO sonic_app;
GRANT UPDATE (title, objective, artist_id, status, status_reason, current_plan_id, agent_run_id, work_id, recording_id, completed_at) ON production_jobs TO sonic_app;
GRANT SELECT, INSERT ON production_briefs, production_plans, lyric_versions, composition_specs, audio_stems, audio_analysis,
  quality_assessments, production_reviews, provider_usage_records TO sonic_app;
GRANT SELECT, INSERT ON generation_requests, generation_attempts, generation_outputs, mixing_sessions, mastering_jobs TO sonic_app;
GRANT UPDATE (status) ON generation_requests TO sonic_app;
GRANT UPDATE (provider_job_id, status, error_class, error_message, finished_at) ON generation_attempts TO sonic_app;
GRANT UPDATE (is_selected, selected_by, selected_at) ON generation_outputs TO sonic_app;
GRANT UPDATE (status, result_asset_version_id, error, finished_at) ON mixing_sessions TO sonic_app;
GRANT UPDATE (status, result_asset_version_id, integrity_verified, error, finished_at) ON mastering_jobs TO sonic_app;
GRANT SELECT ON production_approvals, production_job_events TO sonic_app;   -- written only by definer function / trigger

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'production_jobs', 'production_briefs', 'production_plans', 'lyric_versions', 'composition_specs', 'generation_requests', 'generation_attempts',
    'generation_outputs', 'audio_stems', 'audio_analysis', 'mixing_sessions', 'mastering_jobs', 'quality_assessments', 'production_reviews',
    'production_approvals', 'provider_usage_records', 'production_job_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())', t || '_tenant', t);
  END LOOP;
END $$;

-- ------------------------------------------------------------- permissions ---
INSERT INTO permissions (key, description) VALUES
  ('production:read',        'View production jobs, briefs, plans, lyrics, composition specs, outputs and reports'),
  ('production:write',       'Create production jobs and briefs, start planning, select variants, cancel own jobs'),
  ('production:approve',     'Approve or reject production plans and final results (human decisions)'),
  ('production_costs:read',  'View provider spend and the production cost dashboard')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_key)
SELECT r.id, p.key FROM roles r JOIN permissions p ON
  CASE r.key
    WHEN 'owner'   THEN p.key IN ('production:read', 'production:write', 'production:approve', 'production_costs:read')
    WHEN 'admin'   THEN p.key IN ('production:read', 'production:write', 'production_costs:read')
    WHEN 'manager' THEN p.key IN ('production:read', 'production:write', 'production:approve', 'production_costs:read')
    WHEN 'creator' THEN p.key IN ('production:read', 'production:write')
    WHEN 'viewer'  THEN p.key IN ('production:read')
    ELSE false
  END
WHERE r.tenant_id IS NULL
ON CONFLICT DO NOTHING;
