-- =============================================================================
-- 024_production_spend — Module 04: provider spend joins the Module 02 budget.
--
-- Module 02 reserves a task's maximum LLM cost before it runs and settles it afterwards. Provider generation
-- is spend too, so it must count against the SAME monthly limit and reservations. budget_reservations is
-- generalised: a row belongs EITHER to an agent task (as before) OR to a production generation request.
--
-- Spend accounting rules (documented in ADR-0017):
--  * A reservation is made BEFORE any provider call and is refused when the monthly limit would be exceeded.
--  * Actual spend is the provider's reported charge. When a provider reports none (the documented providers do
--    not), the SONIC estimate counts as spend: an unreported charge is never treated as free.
--  * 'reasoning' (LLM) costs stay in model_usage; they are not counted twice.
-- =============================================================================
ALTER TABLE budget_reservations ALTER COLUMN run_id DROP NOT NULL;
ALTER TABLE budget_reservations ALTER COLUMN task_id DROP NOT NULL;
ALTER TABLE budget_reservations ADD COLUMN production_job_id UUID;
ALTER TABLE budget_reservations ADD COLUMN generation_request_id UUID;
ALTER TABLE budget_reservations ADD CONSTRAINT budget_reservation_scope CHECK (
  (run_id IS NOT NULL AND task_id IS NOT NULL AND production_job_id IS NULL AND generation_request_id IS NULL)
  OR (run_id IS NULL AND task_id IS NULL AND production_job_id IS NOT NULL AND generation_request_id IS NOT NULL));
ALTER TABLE budget_reservations ADD CONSTRAINT uq_reservation_generation_request UNIQUE (generation_request_id);
ALTER TABLE budget_reservations ADD FOREIGN KEY (production_job_id, tenant_id) REFERENCES production_jobs(id, tenant_id);
ALTER TABLE budget_reservations ADD FOREIGN KEY (generation_request_id, tenant_id) REFERENCES generation_requests(id, tenant_id);
CREATE INDEX idx_reservations_job ON budget_reservations (production_job_id) WHERE production_job_id IS NOT NULL;

-- A plan can never exceed the job's own maximum exposure (set by whoever created the job).
CREATE FUNCTION production_plan_job_cap_guard() RETURNS trigger LANGUAGE plpgsql
SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_cap BIGINT;
BEGIN
  SELECT max_exposure_micros INTO v_cap FROM production_jobs WHERE id = NEW.job_id AND tenant_id = NEW.tenant_id;
  IF v_cap > 0 AND NEW.max_exposure_micros > v_cap THEN
    RAISE EXCEPTION 'the plan''s maximum exposure (% micro-dollars) exceeds the job''s limit (%)', NEW.max_exposure_micros, v_cap
      USING ERRCODE = 'check_violation', CONSTRAINT = 'job_exposure_cap_exceeded';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION production_plan_job_cap_guard() FROM PUBLIC;
CREATE TRIGGER production_plans_job_cap BEFORE INSERT ON production_plans FOR EACH ROW EXECUTE FUNCTION production_plan_job_cap_guard();

-- Which start of the production workflow is current (workflow ids are production-<job>-<run_seq>; a job that needs
-- revision can be started again, which gets the next number).
ALTER TABLE production_jobs ADD COLUMN run_seq INT NOT NULL DEFAULT 0;
GRANT UPDATE (run_seq) ON production_jobs TO sonic_app;
