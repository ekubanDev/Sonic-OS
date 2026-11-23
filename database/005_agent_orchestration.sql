-- =============================================================================
-- 005_agent_orchestration — Module 02: Hermes agent orchestration schema.
--
-- Two families of tables:
--  * Agent CATALOGUE (agent_definitions, agent_versions, agent_capabilities,
--    agent_tool_permissions): system definitions (tenant_id NULL) seeded by
--    migration and read-only to the runtime role, like system roles. A nullable
--    tenant_id leaves room for tenant-specific agents later.
--  * EXECUTION state (everything else): always tenant-scoped, protected by RLS
--    in 006.
--
-- Money is stored as integer micro-dollars (1 USD = 1,000,000) to avoid
-- floating-point rounding in budget arithmetic.
-- Evidence tables (workflow_events, agent_execution_logs) are append-only and
-- hash-chained per run by triggers in 006, making tampering detectable.
-- =============================================================================

-- --------------------------------------------------------------- catalogue ---
CREATE TABLE agent_definitions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID REFERENCES tenants(id) ON DELETE CASCADE,
  key         TEXT NOT NULL CHECK (key ~ '^[a-z][a-z0-9_]{1,39}$'),
  name        TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  role        TEXT NOT NULL CHECK (char_length(role) BETWEEN 1 AND 120),
  description TEXT NOT NULL CHECK (char_length(description) <= 2000),
  status      TEXT NOT NULL DEFAULT 'inactive' CHECK (status IN ('active', 'inactive', 'deprecated')),
  -- Why an agent is inactive (e.g. "requires the audio production service").
  status_reason TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT agent_definitions_tenant_key_unique UNIQUE NULLS NOT DISTINCT (tenant_id, key)
);
CREATE TRIGGER agent_definitions_updated_at BEFORE UPDATE ON agent_definitions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Versions are immutable once created: behaviour changes ship as a new version
-- so every run can be traced to the exact prompt/schema/limits it used.
CREATE TABLE agent_versions (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id               UUID NOT NULL REFERENCES agent_definitions(id) ON DELETE CASCADE,
  version                TEXT NOT NULL CHECK (version ~ '^\d+\.\d+\.\d+$'),
  is_current             BOOLEAN NOT NULL DEFAULT false,
  instructions           TEXT NOT NULL CHECK (char_length(instructions) BETWEEN 1 AND 20000),
  -- Logical model route (e.g. {"route": "reasoning"}); mapped to a concrete
  -- provider/model by configuration so vendor IDs never live in migrations.
  model_config           JSONB NOT NULL,
  input_schema           JSONB NOT NULL,
  output_schema          JSONB NOT NULL,
  -- Permissions the initiating user must hold to run this agent at all.
  required_permissions   TEXT[] NOT NULL DEFAULT '{}',
  max_task_budget_micros BIGINT NOT NULL CHECK (max_task_budget_micros > 0),
  timeout_seconds        INT NOT NULL CHECK (timeout_seconds BETWEEN 10 AND 7200),
  max_tool_rounds        INT NOT NULL DEFAULT 3 CHECK (max_tool_rounds BETWEEN 0 AND 10),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version)
);
-- At most one current version per agent.
CREATE UNIQUE INDEX uq_agent_versions_current ON agent_versions(agent_id) WHERE is_current;

CREATE TABLE agent_capabilities (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_version_id UUID NOT NULL REFERENCES agent_versions(id) ON DELETE CASCADE,
  capability       TEXT NOT NULL CHECK (capability ~ '^[a-z][a-z0-9_.]{1,59}$'),
  description      TEXT NOT NULL DEFAULT '',
  UNIQUE (agent_version_id, capability)
);

-- Allow-list of SONIC tools an agent version may REQUEST. Anything not listed
-- is denied. Execution additionally requires the initiating user to hold
-- required_permission (agents never exceed their human's rights).
CREATE TABLE agent_tool_permissions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_version_id    UUID NOT NULL REFERENCES agent_versions(id) ON DELETE CASCADE,
  tool_key            TEXT NOT NULL CHECK (tool_key ~ '^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$'),
  required_permission TEXT REFERENCES permissions(key),
  requires_approval   BOOLEAN NOT NULL DEFAULT false,
  max_calls_per_task  INT NOT NULL DEFAULT 5 CHECK (max_calls_per_task BETWEEN 1 AND 50),
  UNIQUE (agent_version_id, tool_key)
);

-- ------------------------------------------------------------------ budgets ---
CREATE TABLE budget_policies (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                 UUID NOT NULL UNIQUE REFERENCES tenants(id) ON DELETE CASCADE,
  monthly_limit_micros      BIGINT NOT NULL CHECK (monthly_limit_micros >= 0),
  per_run_limit_micros      BIGINT NOT NULL CHECK (per_run_limit_micros >= 0),
  -- Runs whose estimated cost exceeds this need human approval before starting.
  approval_threshold_micros BIGINT NOT NULL CHECK (approval_threshold_micros >= 0),
  currency                  TEXT NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  updated_by                UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (per_run_limit_micros <= monthly_limit_micros)
);
CREATE TRIGGER budget_policies_updated_at BEFORE UPDATE ON budget_policies FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------------ runs ---
CREATE TABLE agent_runs (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  initiated_by          UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  root_agent_version_id UUID NOT NULL REFERENCES agent_versions(id),
  kind                  TEXT NOT NULL CHECK (kind IN ('objective', 'single_agent')),
  objective             TEXT NOT NULL CHECK (char_length(objective) BETWEEN 1 AND 4000),
  input                 JSONB NOT NULL DEFAULT '{}'::jsonb,
  status                TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
                          ('pending', 'planning', 'awaiting_approval', 'running', 'completed',
                           'completed_with_errors', 'failed', 'cancelled')),
  idempotency_key       TEXT CHECK (char_length(idempotency_key) BETWEEN 1 AND 200),
  estimated_cost_micros BIGINT NOT NULL DEFAULT 0,
  actual_cost_micros    BIGINT NOT NULL DEFAULT 0,
  result                JSONB,
  error                 JSONB,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at            TIMESTAMPTZ,
  completed_at          TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE INDEX idx_agent_runs_tenant_created ON agent_runs(tenant_id, created_at DESC);
CREATE TRIGGER agent_runs_updated_at BEFORE UPDATE ON agent_runs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE workflow_instances (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id               UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  task_id              UUID,  -- FK added after agent_tasks exists
  workflow_type        TEXT NOT NULL CHECK (workflow_type IN ('agent_run', 'agent_task')),
  temporal_workflow_id TEXT NOT NULL UNIQUE,
  temporal_namespace   TEXT NOT NULL,
  task_queue           TEXT NOT NULL,
  status               TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'timed_out')),
  started_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at            TIMESTAMPTZ
);
CREATE INDEX idx_workflow_instances_run ON workflow_instances(run_id);

CREATE TABLE agent_tasks (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id           UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  parent_task_id   UUID REFERENCES agent_tasks(id) ON DELETE CASCADE,
  agent_version_id UUID NOT NULL REFERENCES agent_versions(id),
  step_key         TEXT NOT NULL CHECK (step_key ~ '^[a-z][a-z0-9_]{0,39}$'),
  purpose          TEXT NOT NULL CHECK (purpose IN ('plan', 'step', 'report', 'single')),
  depends_on       TEXT[] NOT NULL DEFAULT '{}',
  input            JSONB NOT NULL DEFAULT '{}'::jsonb,
  output           JSONB,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
                     ('pending', 'awaiting_approval', 'running', 'completed', 'failed', 'cancelled', 'skipped')),
  status_reason    TEXT,
  estimated_cost_micros BIGINT NOT NULL DEFAULT 0,
  actual_cost_micros    BIGINT NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at       TIMESTAMPTZ,
  completed_at     TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (run_id, step_key)
);
CREATE INDEX idx_agent_tasks_run ON agent_tasks(run_id);
CREATE TRIGGER agent_tasks_updated_at BEFORE UPDATE ON agent_tasks FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE workflow_instances
  ADD CONSTRAINT workflow_instances_task_fk FOREIGN KEY (task_id) REFERENCES agent_tasks(id) ON DELETE CASCADE;

CREATE TABLE agent_task_attempts (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  task_id                 UUID NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  attempt_number          INT NOT NULL CHECK (attempt_number >= 1),
  kind                    TEXT NOT NULL CHECK (kind IN ('initial', 'tool_followup', 'repair')),
  runtime                 TEXT NOT NULL,
  runtime_run_id          TEXT,
  -- Sent as Idempotency-Key to the runtime: a retried activity re-attaches to
  -- the same remote run instead of starting (and paying for) a second one.
  runtime_idempotency_key TEXT NOT NULL UNIQUE,
  status                  TEXT NOT NULL DEFAULT 'started' CHECK (status IN
                            ('started', 'completed', 'failed', 'cancelled', 'interrupted', 'timed_out')),
  output_valid            BOOLEAN,
  raw_output_sha256       TEXT,
  error                   JSONB,
  started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at             TIMESTAMPTZ,
  UNIQUE (task_id, attempt_number)
);

-- ------------------------------------------------------------- approvals ---
CREATE TABLE approval_requests (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id               UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  task_id              UUID REFERENCES agent_tasks(id) ON DELETE CASCADE,
  kind                 TEXT NOT NULL CHECK (kind IN ('budget', 'plan', 'tool')),
  reason               TEXT NOT NULL CHECK (char_length(reason) <= 1000),
  details              JSONB NOT NULL DEFAULT '{}'::jsonb,
  requested_by         UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
  temporal_workflow_id TEXT NOT NULL,
  -- Idempotency for the requesting activity (one request per gate).
  gate_key             TEXT NOT NULL,
  requested_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at           TIMESTAMPTZ NOT NULL,
  resolved_at          TIMESTAMPTZ,
  UNIQUE (run_id, gate_key)
);
CREATE INDEX idx_approval_requests_pending ON approval_requests(tenant_id, status, requested_at DESC);

-- Exactly one immutable decision per request.
CREATE TABLE approval_decisions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  approval_request_id UUID NOT NULL UNIQUE REFERENCES approval_requests(id) ON DELETE CASCADE,
  decided_by          UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  decision            TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  comment             TEXT CHECK (char_length(comment) <= 1000),
  decided_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- -------------------------------------------------- reservations & usage ---
CREATE TABLE budget_reservations (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id         UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  task_id        UUID NOT NULL UNIQUE REFERENCES agent_tasks(id) ON DELETE CASCADE,
  amount_micros  BIGINT NOT NULL CHECK (amount_micros > 0),
  actual_micros  BIGINT,
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'settled', 'released')),
  period_start   DATE NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at     TIMESTAMPTZ
);
CREATE INDEX idx_budget_reservations_period ON budget_reservations(tenant_id, period_start, status);

CREATE TABLE model_usage (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id             UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  task_id            UUID NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  attempt_id         UUID NOT NULL UNIQUE REFERENCES agent_task_attempts(id) ON DELETE CASCADE,
  runtime            TEXT NOT NULL,
  provider           TEXT,
  model              TEXT,
  input_tokens       BIGINT NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
  output_tokens      BIGINT NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
  cache_read_tokens  BIGINT NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0),
  cache_write_tokens BIGINT NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
  cost_micros        BIGINT NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  pricing_source     TEXT NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_model_usage_tenant_time ON model_usage(tenant_id, created_at);

-- ------------------------------------------------------------- evidence ---
CREATE TABLE agent_tool_invocations (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id              UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  task_id             UUID NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
  attempt_id          UUID NOT NULL REFERENCES agent_task_attempts(id) ON DELETE CASCADE,
  request_index       INT NOT NULL CHECK (request_index >= 0),
  tool_key            TEXT NOT NULL CHECK (char_length(tool_key) <= 100),
  arguments           JSONB NOT NULL DEFAULT '{}'::jsonb,
  decision            TEXT NOT NULL CHECK (decision IN ('allowed', 'denied', 'approved', 'rejected')),
  denial_reason       TEXT,
  approval_request_id UUID REFERENCES approval_requests(id) ON DELETE SET NULL,
  status              TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'denied')),
  result              JSONB,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (attempt_id, request_index)
);
CREATE INDEX idx_tool_invocations_task ON agent_tool_invocations(task_id);

CREATE TABLE workflow_events (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id            UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id               UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  task_id              UUID REFERENCES agent_tasks(id) ON DELETE CASCADE,
  event_type           TEXT NOT NULL CHECK (event_type ~ '^[a-z_]+\.[a-z_.]+$'),
  payload              JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Optional idempotency key so a retried activity does not duplicate events.
  dedupe_key           TEXT,
  -- Position in the run's evidence chain; assigned by trigger under a per-run lock.
  seq                  BIGINT NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  prev_hash            BYTEA,
  hash                 BYTEA NOT NULL,
  UNIQUE (run_id, dedupe_key),
  UNIQUE (run_id, seq)
);
CREATE INDEX idx_workflow_events_run ON workflow_events(run_id, id);

CREATE TABLE agent_execution_logs (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  run_id      UUID NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  task_id     UUID REFERENCES agent_tasks(id) ON DELETE CASCADE,
  attempt_id  UUID REFERENCES agent_task_attempts(id) ON DELETE CASCADE,
  level       TEXT NOT NULL CHECK (level IN ('debug', 'info', 'warn', 'error')),
  message     TEXT NOT NULL CHECK (char_length(message) <= 2000),
  data        JSONB NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key  TEXT,
  seq         BIGINT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  prev_hash   BYTEA,
  hash        BYTEA NOT NULL,
  UNIQUE (run_id, dedupe_key),
  UNIQUE (run_id, seq)
);
CREATE INDEX idx_agent_execution_logs_run ON agent_execution_logs(run_id, id);
