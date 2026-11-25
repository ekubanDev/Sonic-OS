-- =============================================================================
-- 021_production — Module 04: the music production domain (schema).
--
-- Conventions (as Module 02/03): every tenant table has (id, tenant_id) unique and COMPOSITE
-- foreign keys (a plain FK would bypass RLS and let one tenant reference another's row),
-- versions are immutable and numbered by trigger, evidence-like rows are append-only.
--
-- Honesty rules enforced here, not only in code:
--  * Every request/output records whether it came from a SIMULATED provider.
--  * A technical check and an AI artistic assessment are different kinds with different
--    outcome vocabularies; an AI assessment can never be "pass"/"fail" (not objective proof).
--  * A stem says whether the provider DELIVERED it or we DERIVED it by separation;
--    a stereo mix is never recorded as a multitrack stem.
--  * Processed audio is a NEW asset version; results never reuse the source version.
--  * Using a persona or cloned voice needs a consent record (checked by trigger in 022).
-- Row-level security, grants, the state machine and permissions are in 022.
-- =============================================================================

-- ------------------------------------------------------------------- the job ---
CREATE TABLE production_jobs (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title              TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  objective          TEXT NOT NULL CHECK (char_length(objective) BETWEEN 1 AND 5000),
  artist_id          UUID,
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN
                       ('draft', 'planned', 'approved', 'generating', 'processing', 'quality_review', 'rights_review', 'human_review',
                        'completed', 'failed', 'cancelled', 'needs_revision')),
  status_reason      TEXT CHECK (char_length(status_reason) <= 2000),
  current_plan_id    UUID,
  agent_run_id       UUID,            -- the Overseer run that planned this job
  work_id            UUID,            -- set when the approved result is registered in the catalogue
  recording_id       UUID,
  max_exposure_micros BIGINT NOT NULL DEFAULT 0 CHECK (max_exposure_micros >= 0),
  idempotency_key    TEXT CHECK (idempotency_key ~ '^[A-Za-z0-9_.:-]{8,200}$'),
  created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at       TIMESTAMPTZ,
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (artist_id, tenant_id)    REFERENCES artists(id, tenant_id),
  FOREIGN KEY (agent_run_id, tenant_id) REFERENCES agent_runs(id, tenant_id),
  FOREIGN KEY (work_id, tenant_id)      REFERENCES musical_works(id, tenant_id),
  FOREIGN KEY (recording_id, tenant_id) REFERENCES recordings(id, tenant_id),
  CONSTRAINT production_completed_has_time CHECK (status <> 'completed' OR completed_at IS NOT NULL),
  CONSTRAINT production_reason_required CHECK (status NOT IN ('failed', 'cancelled', 'needs_revision') OR status_reason IS NOT NULL)
);
CREATE INDEX idx_production_jobs_status ON production_jobs (tenant_id, status, created_at DESC);
CREATE TRIGGER production_jobs_updated_at BEFORE UPDATE ON production_jobs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Content digest for immutable versions (integrity: any later change to a stored version is detectable).
CREATE FUNCTION production_content_digest() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.content_sha256 := digest(convert_to((to_jsonb(NEW) - 'content_sha256' - 'id' - 'created_at' - 'version')::text, 'UTF8'), 'sha256');
  RETURN NEW;
END $$;

-- ----------------------------------------------------------------- the brief ---
CREATE TABLE production_briefs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL,
  job_id        UUID NOT NULL,
  version       INT NOT NULL DEFAULT 0,
  source        TEXT NOT NULL CHECK (source IN ('human', 'agent')),
  agent_run_id  UUID,
  -- Structured brief: concept, genre positioning, audience, languages, mood, references…
  content       JSONB NOT NULL CHECK (jsonb_typeof(content) = 'object' AND pg_column_size(content) <= 65536),
  created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (job_id, version),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (agent_run_id, tenant_id) REFERENCES agent_runs(id, tenant_id),
  CHECK (source <> 'agent' OR agent_run_id IS NOT NULL)
);
CREATE TRIGGER production_briefs_version BEFORE INSERT ON production_briefs FOR EACH ROW EXECUTE FUNCTION assign_next_version('job_id');

-- ------------------------------------------------------------------ the plan ---
CREATE TABLE production_plans (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,
  job_id                UUID NOT NULL,
  version               INT NOT NULL DEFAULT 0,
  brief_id              UUID NOT NULL,
  steps                 JSONB NOT NULL CHECK (jsonb_typeof(steps) = 'array' AND pg_column_size(steps) <= 65536),
  provider_key          TEXT NOT NULL CHECK (provider_key ~ '^[a-z][a-z0-9_.-]{1,59}$'),
  model_key             TEXT NOT NULL CHECK (char_length(model_key) BETWEEN 1 AND 100),
  simulated             BOOLEAN NOT NULL,
  estimated_cost_micros BIGINT NOT NULL CHECK (estimated_cost_micros >= 0),
  -- The most this plan can possibly cost. 'bounded' means the PROVIDER enforces a limit we send;
  -- 'unbounded_by_provider' means it cannot, so a human must explicitly accept the exposure.
  max_exposure_micros   BIGINT NOT NULL CHECK (max_exposure_micros >= estimated_cost_micros),
  exposure_class        TEXT NOT NULL CHECK (exposure_class IN ('bounded', 'unbounded_by_provider')),
  provider_limits       JSONB NOT NULL DEFAULT '{}'::jsonb,   -- which limits the provider enforces (duration, count, spend…)
  author_kind           TEXT NOT NULL CHECK (author_kind IN ('agent', 'human')),
  agent_run_id          UUID,
  created_by            UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (job_id, version),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (brief_id, tenant_id) REFERENCES production_briefs(id, tenant_id),
  FOREIGN KEY (agent_run_id, tenant_id) REFERENCES agent_runs(id, tenant_id),
  CHECK (exposure_class <> 'bounded' OR provider_limits <> '{}'::jsonb)
);
CREATE TRIGGER production_plans_version BEFORE INSERT ON production_plans FOR EACH ROW EXECUTE FUNCTION assign_next_version('job_id');
ALTER TABLE production_jobs ADD FOREIGN KEY (current_plan_id, tenant_id) REFERENCES production_plans(id, tenant_id);

-- ------------------------------------------------------- lyrics & composition ---
CREATE TABLE lyric_versions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL,
  job_id            UUID NOT NULL,
  version           INT NOT NULL DEFAULT 0,
  parent_version_id UUID,
  title             TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  language          TEXT NOT NULL CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
  -- [{ "name": "Verse 1", "lines": ["…"] }, …]
  sections          JSONB NOT NULL CHECK (jsonb_typeof(sections) = 'array' AND jsonb_array_length(sections) BETWEEN 1 AND 100 AND pg_column_size(sections) <= 131072),
  author_kind       TEXT NOT NULL CHECK (author_kind IN ('agent', 'human')),
  agent_run_id      UUID,
  notes             TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 5000),
  content_sha256    BYTEA CHECK (octet_length(content_sha256) = 32),
  created_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (job_id, version),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (parent_version_id, tenant_id) REFERENCES lyric_versions(id, tenant_id),
  FOREIGN KEY (agent_run_id, tenant_id) REFERENCES agent_runs(id, tenant_id),
  CHECK (author_kind <> 'agent' OR agent_run_id IS NOT NULL)
);
CREATE TRIGGER lyric_versions_version BEFORE INSERT ON lyric_versions FOR EACH ROW EXECUTE FUNCTION assign_next_version('job_id');
CREATE TRIGGER lyric_versions_digest BEFORE INSERT ON lyric_versions FOR EACH ROW EXECUTE FUNCTION production_content_digest();

CREATE TABLE composition_specs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  job_id           UUID NOT NULL,
  version          INT NOT NULL DEFAULT 0,
  lyric_version_id UUID,
  -- tempo, key, rhythm, instrumentation, arrangement, vocal direction, musical references…
  spec             JSONB NOT NULL CHECK (jsonb_typeof(spec) = 'object' AND pg_column_size(spec) <= 65536),
  author_kind      TEXT NOT NULL CHECK (author_kind IN ('agent', 'human')),
  agent_run_id     UUID,
  content_sha256   BYTEA CHECK (octet_length(content_sha256) = 32),
  created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (job_id, version),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (lyric_version_id, tenant_id) REFERENCES lyric_versions(id, tenant_id),
  FOREIGN KEY (agent_run_id, tenant_id) REFERENCES agent_runs(id, tenant_id),
  CHECK (author_kind <> 'agent' OR agent_run_id IS NOT NULL)
);
CREATE TRIGGER composition_specs_version BEFORE INSERT ON composition_specs FOR EACH ROW EXECUTE FUNCTION assign_next_version('job_id');
CREATE TRIGGER composition_specs_digest BEFORE INSERT ON composition_specs FOR EACH ROW EXECUTE FUNCTION production_content_digest();

-- ------------------------------------------------------- generation (provider) ---
CREATE TABLE generation_requests (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL,
  job_id                 UUID NOT NULL,
  plan_id                UUID NOT NULL,
  composition_spec_id    UUID NOT NULL,
  lyric_version_id       UUID,
  provider_key           TEXT NOT NULL CHECK (provider_key ~ '^[a-z][a-z0-9_.-]{1,59}$'),
  model_key              TEXT NOT NULL CHECK (char_length(model_key) BETWEEN 1 AND 100),
  model_version          TEXT CHECK (char_length(model_version) <= 100),
  simulated              BOOLEAN NOT NULL,
  kind                   TEXT NOT NULL CHECK (kind IN ('full_song', 'instrumental', 'vocal_take', 'stem_separation')),
  variant_index          INT NOT NULL DEFAULT 0 CHECK (variant_index BETWEEN 0 AND 99),
  params                 JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params) = 'object' AND pg_column_size(params) <= 16384),
  -- The prompt is stored for provenance. It is tenant-private (RLS) and API responses omit it by default.
  prompt_text            TEXT NOT NULL CHECK (char_length(prompt_text) BETWEEN 1 AND 20000),
  prompt_sha256          BYTEA CHECK (octet_length(prompt_sha256) = 32),
  source_refs            JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(source_refs) = 'array' AND pg_column_size(source_refs) <= 16384),
  -- Voice and likeness: persona or cloned voices need verified consent (trigger in 022).
  voice_identity_mode    TEXT NOT NULL DEFAULT 'none' CHECK (voice_identity_mode IN ('none', 'generic_voice', 'persona_voice', 'cloned_voice')),
  voice_consent_id       UUID,
  -- Snapshot of the provider's commercial-use terms as understood when the request was made.
  commercial_use_declared TEXT NOT NULL DEFAULT 'unknown' CHECK (commercial_use_declared IN ('permitted', 'restricted', 'prohibited', 'unknown')),
  terms_evidence_id      UUID,
  status                 TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'submitted', 'succeeded', 'failed', 'cancelled')),
  estimated_cost_micros  BIGINT NOT NULL CHECK (estimated_cost_micros >= 0),
  -- The spend cap sent to the provider where it supports one; NULL when it cannot be limited.
  provider_cost_cap_micros BIGINT CHECK (provider_cost_cap_micros >= 0),
  idempotency_key        TEXT NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9_.:-]{8,200}$'),
  created_by             UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (plan_id, tenant_id) REFERENCES production_plans(id, tenant_id),
  FOREIGN KEY (composition_spec_id, tenant_id) REFERENCES composition_specs(id, tenant_id),
  FOREIGN KEY (lyric_version_id, tenant_id) REFERENCES lyric_versions(id, tenant_id),
  FOREIGN KEY (voice_consent_id, tenant_id) REFERENCES consent_records(id, tenant_id),
  FOREIGN KEY (terms_evidence_id, tenant_id) REFERENCES evidence_records(id, tenant_id),
  CONSTRAINT voice_consent_required CHECK (voice_identity_mode IN ('none', 'generic_voice') OR voice_consent_id IS NOT NULL)
);
CREATE INDEX idx_generation_requests_job ON generation_requests (job_id, created_at);
CREATE TRIGGER generation_requests_updated_at BEFORE UPDATE ON generation_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE FUNCTION generation_prompt_digest() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.prompt_sha256 := digest(convert_to(NEW.prompt_text, 'UTF8'), 'sha256');
  RETURN NEW;
END $$;
CREATE TRIGGER generation_requests_digest BEFORE INSERT ON generation_requests FOR EACH ROW EXECUTE FUNCTION generation_prompt_digest();
CREATE TRIGGER generation_requests_terminal BEFORE UPDATE ON generation_requests FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('succeeded', 'failed', 'cancelled');

CREATE TABLE generation_attempts (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  request_id       UUID NOT NULL,
  attempt_number   INT NOT NULL DEFAULT 0,
  provider_key     TEXT NOT NULL,
  provider_job_id  TEXT CHECK (char_length(provider_job_id) BETWEEN 1 AND 300),
  status           TEXT NOT NULL DEFAULT 'submitting' CHECK (status IN ('submitting', 'submitted', 'running', 'succeeded', 'failed', 'cancelled', 'timed_out')),
  error_class      TEXT CHECK (error_class IN ('retryable', 'rate_limited', 'permanent', 'authentication', 'content_policy', 'quota_exhausted', 'cancelled', 'unknown')),
  error_message    TEXT CHECK (char_length(error_message) <= 2000),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at      TIMESTAMPTZ,
  UNIQUE (id, tenant_id),
  UNIQUE (request_id, attempt_number),
  FOREIGN KEY (request_id, tenant_id) REFERENCES generation_requests(id, tenant_id),
  CHECK (status NOT IN ('succeeded', 'failed', 'cancelled', 'timed_out') OR finished_at IS NOT NULL),
  CHECK (status NOT IN ('failed', 'timed_out') OR error_class IS NOT NULL)
);
-- A provider job id identifies ONE attempt: a duplicate callback or a retried submit cannot create a second one.
CREATE UNIQUE INDEX uq_generation_attempt_provider_job ON generation_attempts (tenant_id, provider_key, provider_job_id) WHERE provider_job_id IS NOT NULL;
CREATE FUNCTION assign_attempt_number() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('generation_attempts:' || NEW.request_id::text, 0));
  SELECT COALESCE(max(attempt_number), 0) + 1 INTO NEW.attempt_number FROM generation_attempts WHERE request_id = NEW.request_id;
  RETURN NEW;
END $$;
CREATE TRIGGER generation_attempts_number BEFORE INSERT ON generation_attempts FOR EACH ROW EXECUTE FUNCTION assign_attempt_number();
CREATE TRIGGER generation_attempts_terminal BEFORE UPDATE ON generation_attempts FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('succeeded', 'failed', 'cancelled', 'timed_out');

CREATE TABLE generation_outputs (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID NOT NULL,
  job_id                   UUID NOT NULL,
  request_id               UUID NOT NULL,
  attempt_id               UUID NOT NULL,
  output_index             INT NOT NULL CHECK (output_index BETWEEN 0 AND 99),
  kind                     TEXT NOT NULL CHECK (kind IN ('full_mix', 'instrumental', 'vocal')),
  -- The ORIGINAL provider output, preserved as a verified, immutable asset version.
  media_asset_version_id   UUID NOT NULL,
  simulated                BOOLEAN NOT NULL,
  provider_reported_sha256 BYTEA CHECK (octet_length(provider_reported_sha256) = 32),
  is_selected              BOOLEAN NOT NULL DEFAULT false,
  selected_by              UUID REFERENCES users(id) ON DELETE SET NULL,
  selected_at              TIMESTAMPTZ,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  -- A duplicate callback delivering the same output hits this and is ignored (ON CONFLICT DO NOTHING).
  UNIQUE (attempt_id, output_index),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (request_id, tenant_id) REFERENCES generation_requests(id, tenant_id),
  FOREIGN KEY (attempt_id, tenant_id) REFERENCES generation_attempts(id, tenant_id),
  FOREIGN KEY (media_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id),
  CHECK (NOT is_selected OR (selected_by IS NOT NULL AND selected_at IS NOT NULL))
);
CREATE INDEX idx_generation_outputs_job ON generation_outputs (job_id);

CREATE TABLE audio_stems (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL,
  output_id              UUID NOT NULL,
  stem_kind              TEXT NOT NULL CHECK (stem_kind IN ('vocals', 'drums', 'bass', 'other', 'instrumental', 'backing')),
  -- 'provider_delivered': the provider returned this as a separate track.
  -- 'derived_by_separation': WE estimated it from a stereo mix with a named tool (an approximation, not a multitrack).
  source                 TEXT NOT NULL CHECK (source IN ('provider_delivered', 'derived_by_separation')),
  tool                   TEXT CHECK (char_length(tool) BETWEEN 1 AND 200),
  media_asset_version_id UUID NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (output_id, stem_kind, source),
  FOREIGN KEY (output_id, tenant_id) REFERENCES generation_outputs(id, tenant_id),
  FOREIGN KEY (media_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id),
  CHECK (source <> 'derived_by_separation' OR tool IS NOT NULL)
);

-- --------------------------------------------------------------- audio analysis ---
CREATE TABLE audio_analysis (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL,
  job_id                 UUID NOT NULL,
  media_asset_version_id UUID NOT NULL,
  output_id              UUID,
  purpose                TEXT NOT NULL CHECK (purpose IN ('source', 'processed')),
  analyzer               TEXT NOT NULL CHECK (char_length(analyzer) BETWEEN 1 AND 100),
  analyzer_version       TEXT NOT NULL CHECK (char_length(analyzer_version) BETWEEN 1 AND 100),
  container              TEXT,
  codec                  TEXT,
  duration_ms            BIGINT CHECK (duration_ms >= 0),
  sample_rate            INT CHECK (sample_rate > 0),
  channels               SMALLINT CHECK (channels > 0),
  bit_depth              SMALLINT CHECK (bit_depth > 0),
  integrated_lufs        NUMERIC(6, 2),
  loudness_range_lu      NUMERIC(6, 2),
  true_peak_dbtp         NUMERIC(6, 2),
  sample_peak_dbfs       NUMERIC(6, 2),
  clipped_samples        BIGINT CHECK (clipped_samples >= 0),
  silence_leading_ms     INT CHECK (silence_leading_ms >= 0),
  silence_trailing_ms    INT CHECK (silence_trailing_ms >= 0),
  silence_total_ms       BIGINT CHECK (silence_total_ms >= 0),
  waveform_peaks         JSONB CHECK (waveform_peaks IS NULL OR (jsonb_typeof(waveform_peaks) = 'array' AND jsonb_array_length(waveform_peaks) <= 4000)),
  -- Did the file we measured hash to the checksum recorded for the asset version?
  checksum_matches       BOOLEAN NOT NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  -- Re-running the same analyzer on the same file is idempotent.
  UNIQUE (media_asset_version_id, analyzer, analyzer_version),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (media_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id),
  FOREIGN KEY (output_id, tenant_id) REFERENCES generation_outputs(id, tenant_id)
);

-- --------------------------------------------------------------- mix & master ---
CREATE TABLE mixing_sessions (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id               UUID NOT NULL,
  job_id                  UUID NOT NULL,
  source_output_id        UUID NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  tool                    TEXT NOT NULL CHECK (char_length(tool) BETWEEN 1 AND 100),
  tool_version            TEXT NOT NULL CHECK (char_length(tool_version) BETWEEN 1 AND 100),
  parameters              JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(parameters) = 'object' AND pg_column_size(parameters) <= 16384),
  parameters_sha256       BYTEA CHECK (octet_length(parameters_sha256) = 32),
  -- A NEW asset version. Never the source's own version: originals are not overwritten.
  result_asset_version_id UUID,
  error                   TEXT CHECK (char_length(error) <= 2000),
  created_by              UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at             TIMESTAMPTZ,
  UNIQUE (id, tenant_id),
  UNIQUE (source_output_id, parameters_sha256),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (source_output_id, tenant_id) REFERENCES generation_outputs(id, tenant_id),
  FOREIGN KEY (result_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id),
  CHECK (status <> 'completed' OR result_asset_version_id IS NOT NULL)
);
CREATE TRIGGER mixing_sessions_terminal BEFORE UPDATE ON mixing_sessions FOR EACH ROW EXECUTE FUNCTION forbid_terminal_state_change('completed', 'failed', 'cancelled');

CREATE TABLE mastering_jobs (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id                UUID NOT NULL,
  job_id                   UUID NOT NULL,
  mixing_session_id        UUID,
  source_asset_version_id  UUID NOT NULL,
  profile_key              TEXT NOT NULL CHECK (profile_key ~ '^[a-z][a-z0-9_.-]{1,59}$'),
  profile_params           JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(profile_params) = 'object' AND pg_column_size(profile_params) <= 16384),
  params_sha256            BYTEA CHECK (octet_length(params_sha256) = 32),
  status                   TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'completed', 'failed', 'cancelled')),
  tool                     TEXT NOT NULL CHECK (char_length(tool) BETWEEN 1 AND 100),
  tool_version             TEXT NOT NULL CHECK (char_length(tool_version) BETWEEN 1 AND 100),
  result_asset_version_id  UUID,
  -- After processing, the result was re-read and its hash recomputed against the stored value.
  integrity_verified       BOOLEAN NOT NULL DEFAULT false,
  error                    TEXT CHECK (char_length(error) <= 2000),
  created_by               UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at              TIMESTAMPTZ,
  UNIQUE (id, tenant_id),
  UNIQUE (source_asset_version_id, profile_key, params_sha256),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (mixing_session_id, tenant_id) REFERENCES mixing_sessions(id, tenant_id),
  FOREIGN KEY (source_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id),
  FOREIGN KEY (result_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id),
  CONSTRAINT mastering_not_destructive CHECK (result_asset_version_id IS DISTINCT FROM source_asset_version_id),
  CHECK (status <> 'completed' OR (result_asset_version_id IS NOT NULL AND integrity_verified))
);
CREATE TRIGGER mastering_jobs_terminal BEFORE UPDATE ON mastering_jobs FOR EACH ROW EXECUTE FUNCTION forbid_terminal_state_change('completed', 'failed', 'cancelled');

CREATE FUNCTION production_params_digest() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'mixing_sessions' THEN
    NEW.parameters_sha256 := digest(convert_to(NEW.tool || ':' || NEW.tool_version || ':' || NEW.parameters::text, 'UTF8'), 'sha256');
  ELSE
    NEW.params_sha256 := digest(convert_to(NEW.tool || ':' || NEW.tool_version || ':' || NEW.profile_params::text, 'UTF8'), 'sha256');
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER mixing_sessions_digest BEFORE INSERT ON mixing_sessions FOR EACH ROW EXECUTE FUNCTION production_params_digest();
CREATE TRIGGER mastering_jobs_digest BEFORE INSERT ON mastering_jobs FOR EACH ROW EXECUTE FUNCTION production_params_digest();

-- ------------------------------------------------------------ quality & review ---
CREATE TABLE quality_assessments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL,
  job_id                 UUID NOT NULL,
  output_id              UUID,
  media_asset_version_id UUID,
  assessment_kind        TEXT NOT NULL CHECK (assessment_kind IN ('technical', 'ai_artistic')),
  method                 TEXT NOT NULL CHECK (char_length(method) BETWEEN 1 AND 100),
  method_version         TEXT NOT NULL CHECK (char_length(method_version) BETWEEN 1 AND 100),
  thresholds             JSONB NOT NULL DEFAULT '{}'::jsonb,
  evidence               JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(evidence) <= 65536),
  -- Technical: measured against thresholds. AI artistic: an OPINION, never a pass/fail verdict.
  outcome                TEXT NOT NULL,
  summary                TEXT NOT NULL CHECK (char_length(summary) <= 2000),
  model_provider         TEXT,
  model_name             TEXT,
  model_version          TEXT,
  agent_run_id           UUID,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (output_id, tenant_id) REFERENCES generation_outputs(id, tenant_id),
  FOREIGN KEY (media_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id),
  FOREIGN KEY (agent_run_id, tenant_id) REFERENCES agent_runs(id, tenant_id),
  CONSTRAINT quality_outcome_vocabulary CHECK (
    (assessment_kind = 'technical' AND outcome IN ('pass', 'warn', 'fail'))
    OR (assessment_kind = 'ai_artistic' AND outcome IN ('positive', 'mixed', 'concerns', 'not_assessed'))),
  CONSTRAINT ai_assessment_names_its_model CHECK (
    (assessment_kind = 'ai_artistic' AND model_name IS NOT NULL AND model_version IS NOT NULL AND agent_run_id IS NOT NULL)
    OR (assessment_kind = 'technical' AND model_name IS NULL AND agent_run_id IS NULL))
);
CREATE INDEX idx_quality_assessments_job ON quality_assessments (job_id, created_at);

CREATE TABLE production_reviews (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL,
  job_id         UUID NOT NULL,
  review_kind    TEXT NOT NULL CHECK (review_kind IN ('rights', 'creative')),
  -- An agent review is ADVISORY and can never satisfy a human-review requirement.
  reviewer_type  TEXT NOT NULL CHECK (reviewer_type IN ('agent', 'human')),
  outcome        TEXT NOT NULL CHECK (outcome IN ('pass', 'concerns', 'fail')),
  summary        TEXT NOT NULL CHECK (char_length(summary) BETWEEN 1 AND 5000),
  agent_run_id   UUID,
  clearance_id   UUID,
  created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (agent_run_id, tenant_id) REFERENCES agent_runs(id, tenant_id),
  FOREIGN KEY (clearance_id, tenant_id) REFERENCES rights_clearances(id, tenant_id),
  CHECK ((reviewer_type = 'agent' AND agent_run_id IS NOT NULL) OR (reviewer_type = 'human' AND created_by IS NOT NULL))
);
CREATE INDEX idx_production_reviews_job ON production_reviews (job_id, created_at);

-- Human decisions. Inserted ONLY by production_record_approval() (022), which re-checks permission,
-- job state, separation of duties and the unbounded-exposure acknowledgement.
CREATE TABLE production_approvals (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL,
  job_id                UUID NOT NULL,
  plan_id               UUID,
  kind                  TEXT NOT NULL CHECK (kind IN ('plan', 'final')),
  decision              TEXT NOT NULL CHECK (decision IN ('approved', 'rejected')),
  comment               TEXT CHECK (char_length(comment) <= 2000),
  acknowledged_unbounded BOOLEAN NOT NULL DEFAULT false,
  decided_by            UUID NOT NULL REFERENCES users(id),
  -- clock_timestamp(), not now(): ordering against the transition log must hold even inside one transaction.
  decided_at            TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (plan_id, tenant_id) REFERENCES production_plans(id, tenant_id),
  CHECK (kind <> 'plan' OR plan_id IS NOT NULL),
  CHECK (decision <> 'rejected' OR comment IS NOT NULL)
);
-- A plan is decided once.
CREATE UNIQUE INDEX uq_production_plan_decision ON production_approvals (plan_id) WHERE kind = 'plan';
CREATE INDEX idx_production_approvals_job ON production_approvals (job_id, decided_at DESC);

-- ----------------------------------------------------------------- cost ledger ---
CREATE TABLE provider_usage_records (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  job_id           UUID NOT NULL,
  request_id       UUID,
  attempt_id       UUID,
  provider_key     TEXT NOT NULL,
  model_key        TEXT NOT NULL,
  cost_category    TEXT NOT NULL CHECK (cost_category IN ('generation', 'failed_attempt', 'retry', 'processing', 'reasoning')),
  -- An estimate is never silently treated as an actual charge.
  is_estimate      BOOLEAN NOT NULL,
  amount_micros    BIGINT NOT NULL CHECK (amount_micros >= 0),
  units            JSONB NOT NULL DEFAULT '{}'::jsonb,      -- seconds, tokens, credits…
  reported_by      TEXT NOT NULL CHECK (reported_by IN ('provider', 'sonic_estimate', 'sonic_measurement')),
  recorded_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id),
  FOREIGN KEY (request_id, tenant_id) REFERENCES generation_requests(id, tenant_id),
  FOREIGN KEY (attempt_id, tenant_id) REFERENCES generation_attempts(id, tenant_id),
  CHECK (is_estimate = (reported_by = 'sonic_estimate'))
);
-- One cost record per attempt and category: a duplicate provider callback cannot double-charge the ledger.
CREATE UNIQUE INDEX uq_provider_usage_attempt ON provider_usage_records (attempt_id, cost_category, is_estimate) WHERE attempt_id IS NOT NULL;
CREATE INDEX idx_provider_usage_job ON provider_usage_records (job_id, recorded_at);

-- ------------------------------------------------------------ transition log ---
CREATE TABLE production_job_events (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL,
  job_id         UUID NOT NULL,
  from_status    TEXT,
  to_status      TEXT NOT NULL,
  actor_user_id  UUID REFERENCES users(id) ON DELETE SET NULL,
  reason         TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (job_id, tenant_id) REFERENCES production_jobs(id, tenant_id)
);
CREATE INDEX idx_production_job_events_job ON production_job_events (job_id, created_at);
