-- =============================================================================
-- 006_agent_rls — grants, row-level security and integrity guarantees for the
-- agent orchestration schema (005). Follows the 003 security model:
-- the runtime role sonic_app gets least-privilege, column-level grants, and
-- every tenant-scoped table is filtered by app.tenant_id.
-- =============================================================================

-- ---------------------------------------------- cross-tenant FK hardening ---
-- PostgreSQL foreign-key checks bypass RLS, so a plain FK would let a buggy
-- caller attach a child row in tenant A to a parent in tenant B. Composite
-- (id, tenant_id) foreign keys make that structurally impossible.
ALTER TABLE agent_runs          ADD CONSTRAINT agent_runs_id_tenant_key          UNIQUE (id, tenant_id);
ALTER TABLE agent_tasks         ADD CONSTRAINT agent_tasks_id_tenant_key         UNIQUE (id, tenant_id);
ALTER TABLE agent_task_attempts ADD CONSTRAINT agent_task_attempts_id_tenant_key UNIQUE (id, tenant_id);
ALTER TABLE approval_requests   ADD CONSTRAINT approval_requests_id_tenant_key   UNIQUE (id, tenant_id);

ALTER TABLE agent_tasks            ADD CONSTRAINT agent_tasks_run_tenant_fk        FOREIGN KEY (run_id, tenant_id) REFERENCES agent_runs(id, tenant_id) ON DELETE CASCADE;
ALTER TABLE workflow_instances     ADD CONSTRAINT workflow_instances_run_tenant_fk FOREIGN KEY (run_id, tenant_id) REFERENCES agent_runs(id, tenant_id) ON DELETE CASCADE;
ALTER TABLE agent_task_attempts    ADD CONSTRAINT attempts_task_tenant_fk          FOREIGN KEY (task_id, tenant_id) REFERENCES agent_tasks(id, tenant_id) ON DELETE CASCADE;
ALTER TABLE approval_requests      ADD CONSTRAINT approval_requests_run_tenant_fk  FOREIGN KEY (run_id, tenant_id) REFERENCES agent_runs(id, tenant_id) ON DELETE CASCADE;
ALTER TABLE approval_decisions     ADD CONSTRAINT approval_decisions_req_tenant_fk FOREIGN KEY (approval_request_id, tenant_id) REFERENCES approval_requests(id, tenant_id) ON DELETE CASCADE;
ALTER TABLE budget_reservations    ADD CONSTRAINT reservations_task_tenant_fk      FOREIGN KEY (task_id, tenant_id) REFERENCES agent_tasks(id, tenant_id) ON DELETE CASCADE;
ALTER TABLE model_usage            ADD CONSTRAINT model_usage_attempt_tenant_fk    FOREIGN KEY (attempt_id, tenant_id) REFERENCES agent_task_attempts(id, tenant_id) ON DELETE CASCADE;
ALTER TABLE agent_tool_invocations ADD CONSTRAINT tool_invocations_attempt_tenant_fk FOREIGN KEY (attempt_id, tenant_id) REFERENCES agent_task_attempts(id, tenant_id) ON DELETE CASCADE;
ALTER TABLE workflow_events        ADD CONSTRAINT workflow_events_run_tenant_fk    FOREIGN KEY (run_id, tenant_id) REFERENCES agent_runs(id, tenant_id) ON DELETE CASCADE;
ALTER TABLE agent_execution_logs   ADD CONSTRAINT execution_logs_run_tenant_fk     FOREIGN KEY (run_id, tenant_id) REFERENCES agent_runs(id, tenant_id) ON DELETE CASCADE;

-- -------------------------------------------------------------- grants ---
GRANT SELECT ON agent_definitions, agent_versions, agent_capabilities, agent_tool_permissions TO sonic_app;

GRANT SELECT, INSERT ON budget_policies TO sonic_app;
GRANT UPDATE (monthly_limit_micros, per_run_limit_micros, approval_threshold_micros, updated_by) ON budget_policies TO sonic_app;

GRANT SELECT, INSERT ON agent_runs TO sonic_app;
GRANT UPDATE (status, estimated_cost_micros, actual_cost_micros, result, error, started_at, completed_at) ON agent_runs TO sonic_app;

GRANT SELECT, INSERT ON workflow_instances TO sonic_app;
GRANT UPDATE (status, closed_at) ON workflow_instances TO sonic_app;

GRANT SELECT, INSERT ON agent_tasks TO sonic_app;
GRANT UPDATE (status, status_reason, output, estimated_cost_micros, actual_cost_micros, started_at, completed_at) ON agent_tasks TO sonic_app;

GRANT SELECT, INSERT ON agent_task_attempts TO sonic_app;
GRANT UPDATE (runtime_run_id, status, output_valid, raw_output_sha256, error, finished_at) ON agent_task_attempts TO sonic_app;

GRANT SELECT, INSERT ON approval_requests TO sonic_app;
GRANT UPDATE (status, resolved_at) ON approval_requests TO sonic_app;

GRANT SELECT, INSERT ON budget_reservations TO sonic_app;
GRANT UPDATE (status, actual_micros, settled_at) ON budget_reservations TO sonic_app;

-- Append-only evidence: no UPDATE or DELETE for the runtime role.
GRANT SELECT, INSERT ON approval_decisions, model_usage, agent_tool_invocations, workflow_events, agent_execution_logs TO sonic_app;

-- ------------------------------------------------------------------ RLS ---
ALTER TABLE agent_definitions      ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_versions         ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_capabilities     ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_tool_permissions ENABLE ROW LEVEL SECURITY;

-- Catalogue: system agents are visible to everyone; tenant agents (future) only in-tenant.
CREATE POLICY agent_definitions_select ON agent_definitions FOR SELECT
  USING (tenant_id IS NULL OR tenant_id = app_current_tenant_id());
CREATE POLICY agent_versions_select ON agent_versions FOR SELECT
  USING (EXISTS (SELECT 1 FROM agent_definitions d WHERE d.id = agent_versions.agent_id));
CREATE POLICY agent_capabilities_select ON agent_capabilities FOR SELECT
  USING (EXISTS (SELECT 1 FROM agent_versions v WHERE v.id = agent_capabilities.agent_version_id));
CREATE POLICY agent_tool_permissions_select ON agent_tool_permissions FOR SELECT
  USING (EXISTS (SELECT 1 FROM agent_versions v WHERE v.id = agent_tool_permissions.agent_version_id));

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'budget_policies', 'agent_runs', 'workflow_instances', 'agent_tasks', 'agent_task_attempts',
    'approval_requests', 'approval_decisions', 'budget_reservations', 'model_usage',
    'agent_tool_invocations', 'workflow_events', 'agent_execution_logs'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())',
      t || '_tenant', t);
  END LOOP;
END $$;

-- ------------------------------------------------------ terminal states ---
-- Once a run/task/attempt/approval reaches a terminal state it is evidence and
-- cannot be rewritten (e.g. a completed run's result cannot be edited later).
CREATE FUNCTION forbid_terminal_state_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = ANY (TG_ARGV::text[]) THEN
    RAISE EXCEPTION '% % is in terminal state % and cannot be modified', TG_TABLE_NAME, OLD.id, OLD.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'terminal_state_immutable';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER agent_runs_terminal BEFORE UPDATE ON agent_runs FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('completed', 'completed_with_errors', 'failed', 'cancelled');
CREATE TRIGGER agent_tasks_terminal BEFORE UPDATE ON agent_tasks FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('completed', 'failed', 'cancelled', 'skipped');
CREATE TRIGGER agent_task_attempts_terminal BEFORE UPDATE ON agent_task_attempts FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('completed', 'failed', 'cancelled', 'interrupted', 'timed_out');
CREATE TRIGGER approval_requests_terminal BEFORE UPDATE ON approval_requests FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('approved', 'rejected', 'expired', 'cancelled');
CREATE TRIGGER budget_reservations_terminal BEFORE UPDATE ON budget_reservations FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('settled', 'released');

-- A decision can only be recorded against a pending, unexpired request.
CREATE FUNCTION enforce_approval_decision_valid() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r RECORD;
BEGIN
  SELECT status, expires_at INTO r FROM approval_requests WHERE id = NEW.approval_request_id FOR UPDATE;
  IF NOT FOUND OR r.status <> 'pending' OR r.expires_at <= now() THEN
    RAISE EXCEPTION 'approval request % is not pending', NEW.approval_request_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'approval_not_pending';
  END IF;
  NEW.decided_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER approval_decisions_valid BEFORE INSERT ON approval_decisions FOR EACH ROW
  EXECUTE FUNCTION enforce_approval_decision_valid();

-- ------------------------------------------------- evidence hash chain ---
-- Each evidence row stores hash = sha256(prev_hash || canonical(row)), with
-- rows ordered by a per-run seq assigned under a transaction-scoped advisory
-- lock. Any later modification or deletion (even by a superuser) breaks the
-- chain, which verify_run_evidence() detects. The server clock is used for
-- created_at; callers cannot backdate evidence.
-- Canonical, session-independent serialisation of an evidence row: drops the
-- chain columns and renders created_at as epoch seconds (to_jsonb would use the
-- session TimeZone, making hashes depend on client settings).
CREATE FUNCTION evidence_canonical(p_row JSONB, p_created_at TIMESTAMPTZ) RETURNS BYTEA
LANGUAGE sql IMMUTABLE AS $$
  SELECT convert_to(((p_row - 'hash' - 'prev_hash' - 'id')
          || jsonb_build_object('created_at', EXTRACT(EPOCH FROM p_created_at)::text))::text, 'UTF8')
$$;

CREATE FUNCTION evidence_hash_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_prev_hash BYTEA;
  v_prev_seq  BIGINT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(TG_TABLE_NAME || ':' || NEW.run_id::text, 0));
  EXECUTE format('SELECT hash, seq FROM %I WHERE run_id = $1 ORDER BY seq DESC LIMIT 1', TG_TABLE_NAME)
    INTO v_prev_hash, v_prev_seq USING NEW.run_id;
  NEW.seq := COALESCE(v_prev_seq, 0) + 1;
  NEW.prev_hash := v_prev_hash;
  NEW.created_at := now();
  NEW.hash := digest(COALESCE(v_prev_hash, ''::bytea) || evidence_canonical(to_jsonb(NEW), NEW.created_at), 'sha256');
  RETURN NEW;
END $$;

CREATE TRIGGER workflow_events_chain BEFORE INSERT ON workflow_events FOR EACH ROW EXECUTE FUNCTION evidence_hash_chain();
CREATE TRIGGER agent_execution_logs_chain BEFORE INSERT ON agent_execution_logs FOR EACH ROW EXECUTE FUNCTION evidence_hash_chain();

-- Recomputes both chains for a run (RLS-scoped: callers can only verify their tenant's runs).
CREATE FUNCTION verify_run_evidence(p_run UUID)
RETURNS TABLE (table_name TEXT, rows_checked BIGINT, valid BOOLEAN, first_invalid_seq BIGINT)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  t   TEXT;
  rec RECORD;
  v_prev BYTEA;
  v_expected_seq BIGINT;
  v_count BIGINT;
  v_bad BIGINT;
BEGIN
  FOREACH t IN ARRAY ARRAY['workflow_events', 'agent_execution_logs'] LOOP
    v_prev := NULL; v_expected_seq := 1; v_count := 0; v_bad := NULL;
    FOR rec IN EXECUTE format('SELECT * FROM %I WHERE run_id = $1 ORDER BY seq', t) USING p_run LOOP
      v_count := v_count + 1;
      IF v_bad IS NULL AND (
           rec.seq <> v_expected_seq
        OR rec.prev_hash IS DISTINCT FROM v_prev
        OR rec.hash <> digest(COALESCE(v_prev, ''::bytea) || evidence_canonical(to_jsonb(rec), rec.created_at), 'sha256')) THEN
        v_bad := rec.seq;
      END IF;
      v_prev := rec.hash;
      v_expected_seq := v_expected_seq + 1;
    END LOOP;
    table_name := t; rows_checked := v_count; valid := v_bad IS NULL; first_invalid_seq := v_bad;
    RETURN NEXT;
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION verify_run_evidence(UUID) TO sonic_app;
