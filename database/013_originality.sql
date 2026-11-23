-- =============================================================================
-- 013_originality — originality assessment subsystem.
--
-- An assessment is a set of INDEPENDENT checks, each recorded with its method,
-- method version, the reference corpus it compared against, a score and a
-- finding. Hard rules enforced here, not just in code:
--  * the finding vocabulary has no "original"/"cleared"/"safe" value: the
--    strongest negative result is 'no_match_found_in_corpus' — a statement
--    about a stated corpus, never proof of originality;
--  * an audio-fingerprint result must name an authorised reference corpus, or be
--    'not_run'. SONIC does not claim to search catalogues it has no access to;
--  * results are insert-only (evidence).
-- =============================================================================

-- A reference corpus is something the tenant is AUTHORISED to compare against
-- (its own catalogue, a licensed library, public-domain text). Creating one is
-- an assertion of authorisation; licensed corpora must cite licence evidence.
CREATE TABLE reference_corpora (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name               TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  corpus_type        TEXT NOT NULL CHECK (corpus_type IN ('audio_fingerprint', 'lyrics', 'metadata')),
  authorization_basis TEXT NOT NULL CHECK (authorization_basis IN ('owned', 'licensed', 'public_domain')),
  licence_evidence_id UUID,
  version            TEXT NOT NULL DEFAULT '1' CHECK (char_length(version) <= 50),
  description        TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, name, version),
  FOREIGN KEY (licence_evidence_id, tenant_id) REFERENCES evidence_records(id, tenant_id),
  CONSTRAINT licensed_corpus_needs_evidence CHECK (authorization_basis <> 'licensed' OR licence_evidence_id IS NOT NULL)
);

CREATE TABLE reference_corpus_entries (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL,
  corpus_id   UUID NOT NULL,
  entry_key   TEXT NOT NULL CHECK (char_length(entry_key) BETWEEN 1 AND 200),
  title       TEXT NOT NULL CHECK (char_length(title) <= 300),
  text_body   TEXT CHECK (char_length(text_body) <= 100000),   -- lyrics corpora
  fingerprint BYTEA CHECK (octet_length(fingerprint) <= 1048576), -- audio corpora: opaque to SONIC, meaningful to the analyser plugin
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(metadata) <= 16384),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (corpus_id, entry_key),
  FOREIGN KEY (corpus_id, tenant_id) REFERENCES reference_corpora(id, tenant_id)
);

CREATE TABLE originality_assessments (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  subject_id       UUID NOT NULL,
  status           TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed')),
  -- Rights revision at the time of the run: lets the UI show the assessment is out of date.
  subject_revision BIGINT NOT NULL,
  summary          JSONB,
  idempotency_key  TEXT CHECK (char_length(idempotency_key) BETWEEN 8 AND 200),
  requested_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ,
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id)
);
CREATE INDEX idx_originality_subject ON originality_assessments (subject_id, created_at DESC);

CREATE TABLE originality_results (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL,
  assessment_id     UUID NOT NULL,
  method            TEXT NOT NULL CHECK (method IN
                      ('exact_hash', 'duplicate_asset', 'audio_fingerprint', 'lyrics_similarity', 'metadata_consistency', 'sample_declarations', 'consent_requirements')),
  method_version    TEXT NOT NULL CHECK (char_length(method_version) BETWEEN 1 AND 50),
  reference_corpus_id UUID,
  reference_corpus_label TEXT NOT NULL CHECK (char_length(reference_corpus_label) BETWEEN 1 AND 300),
  score             NUMERIC(5, 4) CHECK (score BETWEEN 0 AND 1),
  finding           TEXT NOT NULL CHECK (finding IN
                      ('match_found', 'high_similarity', 'moderate_similarity', 'no_match_found_in_corpus', 'inconclusive', 'not_run',
                       'inconsistency', 'requirement_unmet', 'ok')),
  summary           TEXT NOT NULL CHECK (char_length(summary) <= 2000),
  details           JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(details) <= 65536),
  evaluated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (assessment_id, tenant_id) REFERENCES originality_assessments(id, tenant_id),
  FOREIGN KEY (reference_corpus_id, tenant_id) REFERENCES reference_corpora(id, tenant_id),
  -- Never claim to have searched a catalogue we are not authorised to use.
  CONSTRAINT fingerprint_needs_authorised_corpus CHECK (method <> 'audio_fingerprint' OR finding = 'not_run' OR reference_corpus_id IS NOT NULL)
);
CREATE INDEX idx_originality_results_assessment ON originality_results (assessment_id);

-- Declared samples / interpolations / reference assets. This is a DECLARATION,
-- not detection: an undeclared sample is invisible to SONIC.
CREATE TABLE sample_declarations (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL,
  subject_id           UUID NOT NULL,
  declaration_kind     TEXT NOT NULL CHECK (declaration_kind IN ('sample', 'interpolation', 'reference_asset', 'loop_library')),
  source_title         TEXT NOT NULL CHECK (char_length(source_title) BETWEEN 1 AND 300),
  source_artist        TEXT CHECK (char_length(source_artist) <= 300),
  description          TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  license_agreement_id UUID,
  status               TEXT NOT NULL DEFAULT 'declared' CHECK (status IN ('declared', 'licensed', 'unlicensed', 'withdrawn')),
  created_by           UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id),
  FOREIGN KEY (license_agreement_id, tenant_id) REFERENCES license_agreements(id, tenant_id),
  CHECK (status <> 'licensed' OR license_agreement_id IS NOT NULL)
);
CREATE TRIGGER sample_declarations_bump AFTER INSERT OR UPDATE ON sample_declarations FOR EACH ROW EXECUTE FUNCTION rights_bump_subject();

GRANT SELECT, INSERT ON reference_corpora, reference_corpus_entries, originality_results TO sonic_app;
GRANT UPDATE (status) ON reference_corpora TO sonic_app;
GRANT SELECT, INSERT ON originality_assessments, sample_declarations TO sonic_app;
GRANT UPDATE (status, summary, completed_at) ON originality_assessments TO sonic_app;
GRANT UPDATE (status, license_agreement_id) ON sample_declarations TO sonic_app;
CREATE TRIGGER originality_assessments_terminal BEFORE UPDATE ON originality_assessments FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('completed', 'failed');

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['reference_corpora', 'reference_corpus_entries', 'originality_assessments', 'originality_results', 'sample_declarations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())',
      t || '_tenant', t);
  END LOOP;
END $$;
