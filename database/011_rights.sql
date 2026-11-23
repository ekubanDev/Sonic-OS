-- =============================================================================
-- 011_rights — Module 03: rights, provenance and evidence.
--
-- Principles
--  * Distinct rights are tracked separately per subject: composition, recording,
--    lyrics, voice, likeness, artwork, video. Commercial-use permission from an
--    AI provider is NOT ownership: model_license_versions records both
--    separately and nothing infers one from the other.
--  * rights_subjects is the single strictly-typed anchor every rights record
--    points at (one composite FK instead of five nullable ones per table), and
--    carries rights_revision, bumped by trigger on ANY change to that subject's
--    rights data. Clearances (013) record the revision they were computed at, so
--    a change makes them stale automatically.
--  * Commercially significant evidence is immutable and hash-chained per tenant.
--  * Shares are integer basis points (10000 = 100%): no floating-point drift.
-- Grants, RLS and permissions: 012.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS btree_gist;  -- exclusion constraints mixing equality and ranges

-- ------------------------------------------------------------ rights_subjects ---
CREATE TABLE rights_subjects (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subject_kind        TEXT NOT NULL CHECK (subject_kind IN ('work', 'recording', 'audiovisual', 'asset', 'artist')),
  work_id             UUID,
  recording_id        UUID,
  audiovisual_work_id UUID,
  media_asset_id      UUID,
  artist_id           UUID,
  rights_revision     BIGINT NOT NULL DEFAULT 0,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (work_id, tenant_id) REFERENCES musical_works(id, tenant_id),
  FOREIGN KEY (recording_id, tenant_id) REFERENCES recordings(id, tenant_id),
  FOREIGN KEY (audiovisual_work_id, tenant_id) REFERENCES audiovisual_works(id, tenant_id),
  FOREIGN KEY (media_asset_id, tenant_id) REFERENCES media_assets(id, tenant_id),
  FOREIGN KEY (artist_id, tenant_id) REFERENCES artists(id, tenant_id),
  -- exactly one target, and it matches the declared kind
  CHECK (num_nonnulls(work_id, recording_id, audiovisual_work_id, media_asset_id, artist_id) = 1),
  CHECK ((subject_kind = 'work' AND work_id IS NOT NULL) OR (subject_kind = 'recording' AND recording_id IS NOT NULL)
      OR (subject_kind = 'audiovisual' AND audiovisual_work_id IS NOT NULL) OR (subject_kind = 'asset' AND media_asset_id IS NOT NULL)
      OR (subject_kind = 'artist' AND artist_id IS NOT NULL))
);
-- One subject per catalogue entity.
CREATE UNIQUE INDEX uq_rs_work ON rights_subjects (work_id) WHERE work_id IS NOT NULL;
CREATE UNIQUE INDEX uq_rs_recording ON rights_subjects (recording_id) WHERE recording_id IS NOT NULL;
CREATE UNIQUE INDEX uq_rs_audiovisual ON rights_subjects (audiovisual_work_id) WHERE audiovisual_work_id IS NOT NULL;
CREATE UNIQUE INDEX uq_rs_asset ON rights_subjects (media_asset_id) WHERE media_asset_id IS NOT NULL;
CREATE UNIQUE INDEX uq_rs_artist ON rights_subjects (artist_id) WHERE artist_id IS NOT NULL;

-- Bumps a subject's revision. SECURITY DEFINER because the runtime role may not
-- update rights_subjects directly (it must not be able to forge a "no change").
CREATE FUNCTION rights_touch_subject(p_subject UUID) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE rights_subjects SET rights_revision = rights_revision + 1 WHERE id = p_subject
$$;
REVOKE ALL ON FUNCTION rights_touch_subject(UUID) FROM PUBLIC;

-- ---------------------------------------------------------------- holders ---
CREATE TABLE rights_holders (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  holder_type  TEXT NOT NULL CHECK (holder_type IN ('person', 'company', 'collective', 'estate')),
  legal_name   TEXT NOT NULL CHECK (char_length(legal_name) BETWEEN 1 AND 300),
  display_name TEXT CHECK (char_length(display_name) <= 300),
  email        TEXT CHECK (char_length(email) <= 254),
  country      TEXT CHECK (country ~ '^[A-Z]{2}$'),
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by   UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id)
);
CREATE TRIGGER rights_holders_updated_at BEFORE UPDATE ON rights_holders FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- --------------------------------------------------------------- evidence ---
-- Immutable, hash-chained per tenant. A correction is a NEW record that
-- supersedes the old one; nothing is edited. body is free text extracted from a
-- document and is UNTRUSTED content: it is never interpreted as instructions
-- (agents receive it only inside <untrusted_data> blocks).
CREATE TABLE evidence_records (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  seq                    BIGINT NOT NULL,
  evidence_kind          TEXT NOT NULL CHECK (evidence_kind IN
                           ('contract', 'consent_form', 'registration', 'provider_terms', 'sample_license', 'identity_verification',
                            'correspondence', 'statement', 'screenshot', 'other')),
  subject_id             UUID,
  holder_id              UUID,
  title                  TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  body                   TEXT CHECK (char_length(body) <= 20000),
  media_asset_version_id UUID,
  content_sha256         BYTEA NOT NULL CHECK (octet_length(content_sha256) = 32),
  document_date          DATE,
  source                 TEXT NOT NULL DEFAULT 'uploaded' CHECK (source IN ('uploaded', 'entered', 'agent_extracted', 'imported')),
  supersedes_id          UUID,
  created_by             UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  prev_hash              BYTEA,
  hash                   BYTEA NOT NULL,
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, seq),
  -- The same document attached to the same subject twice is one piece of evidence.
  CONSTRAINT evidence_not_duplicated UNIQUE NULLS NOT DISTINCT (tenant_id, evidence_kind, content_sha256, subject_id, holder_id),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id),
  FOREIGN KEY (holder_id, tenant_id) REFERENCES rights_holders(id, tenant_id),
  FOREIGN KEY (media_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id),
  FOREIGN KEY (supersedes_id, tenant_id) REFERENCES evidence_records(id, tenant_id)
);
CREATE INDEX idx_evidence_subject ON evidence_records (subject_id);

-- Only a VERIFIED file can back evidence (a quarantined upload proves nothing).
CREATE FUNCTION enforce_evidence_asset_verified() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.media_asset_version_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM media_asset_versions v WHERE v.id = NEW.media_asset_version_id AND v.tenant_id = NEW.tenant_id AND v.status = 'verified') THEN
    RAISE EXCEPTION 'evidence document % is not a verified upload', NEW.media_asset_version_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'evidence_document_not_verified';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION enforce_evidence_asset_verified() FROM PUBLIC;

-- Per-tenant hash chain (same technique as 006, keyed by tenant). Only DATE and
-- created_at (canonicalised) are time-valued, so the hash is time-zone independent.
CREATE FUNCTION rights_evidence_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_prev_hash BYTEA;
  v_prev_seq  BIGINT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('rights_evidence:' || NEW.tenant_id::text, 0));
  SELECT hash, seq INTO v_prev_hash, v_prev_seq FROM evidence_records WHERE tenant_id = NEW.tenant_id ORDER BY seq DESC LIMIT 1;
  NEW.seq := COALESCE(v_prev_seq, 0) + 1;
  NEW.prev_hash := v_prev_hash;
  NEW.created_at := now();
  NEW.hash := digest(COALESCE(v_prev_hash, ''::bytea) || evidence_canonical(to_jsonb(NEW), NEW.created_at), 'sha256');
  RETURN NEW;
END $$;
CREATE TRIGGER evidence_records_verified BEFORE INSERT ON evidence_records FOR EACH ROW EXECUTE FUNCTION enforce_evidence_asset_verified();
CREATE TRIGGER evidence_records_chain BEFORE INSERT ON evidence_records FOR EACH ROW EXECUTE FUNCTION rights_evidence_chain();
CREATE FUNCTION evidence_touch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.subject_id IS NOT NULL THEN PERFORM rights_touch_subject(NEW.subject_id); END IF;
  IF NEW.holder_id IS NOT NULL THEN PERFORM rights_touch_holder(NEW.holder_id); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER evidence_records_touch AFTER INSERT ON evidence_records FOR EACH ROW EXECUTE FUNCTION evidence_touch();

-- Recomputes the tenant's evidence chain (RLS-scoped to the caller's tenant).
CREATE FUNCTION verify_rights_evidence()
RETURNS TABLE (rows_checked BIGINT, valid BOOLEAN, first_invalid_seq BIGINT)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  rec RECORD; v_prev BYTEA; v_expected BIGINT := 1; v_count BIGINT := 0; v_bad BIGINT;
BEGIN
  FOR rec IN SELECT * FROM evidence_records WHERE tenant_id = app_current_tenant_id() ORDER BY seq LOOP
    v_count := v_count + 1;
    IF v_bad IS NULL AND (rec.seq <> v_expected OR rec.prev_hash IS DISTINCT FROM v_prev
        OR rec.hash <> digest(COALESCE(v_prev, ''::bytea) || evidence_canonical(to_jsonb(rec), rec.created_at), 'sha256')) THEN
      v_bad := rec.seq;
    END IF;
    v_prev := rec.hash; v_expected := v_expected + 1;
  END LOOP;
  rows_checked := v_count; valid := v_bad IS NULL; first_invalid_seq := v_bad;
  RETURN NEXT;
END $$;

-- Links evidence to the specific rights record it supports (exactly one target).
-- (Created after the target tables below.)

-- --------------------------------------------------------- contributions ---
CREATE TABLE creative_contributions (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL,
  subject_id         UUID NOT NULL,
  holder_id          UUID NOT NULL,
  contribution_role  TEXT NOT NULL CHECK (contribution_role IN
                       ('composer', 'lyricist', 'arranger', 'performer', 'vocalist', 'producer', 'mixer', 'mastering_engineer',
                        'visual_artist', 'director', 'editor', 'sampled_source', 'other')),
  -- How the contribution was made. AI involvement is recorded, never inferred.
  creation_mode      TEXT NOT NULL DEFAULT 'human' CHECK (creation_mode IN ('human', 'ai_assisted', 'ai_generated')),
  description        TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 2000),
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'withdrawn')),
  created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id),
  FOREIGN KEY (holder_id, tenant_id) REFERENCES rights_holders(id, tenant_id)
);
CREATE INDEX idx_contributions_subject ON creative_contributions (subject_id);

-- ------------------------------------------------------- ownership claims ---
-- Each right type is tracked independently. Claims are ASSERTIONS: conflicting
-- ones may be recorded (disputes are real) and are surfaced by the clearance
-- engine. What the database forbids is VERIFYING more than 100% of a right.
CREATE TABLE ownership_claims (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  subject_id      UUID NOT NULL,
  right_type      TEXT NOT NULL CHECK (right_type IN ('composition', 'recording', 'lyrics', 'voice', 'likeness', 'artwork', 'video')),
  holder_id       UUID NOT NULL,
  share_bp        INT NOT NULL CHECK (share_bp BETWEEN 1 AND 10000),
  basis           TEXT NOT NULL CHECK (basis IN ('authorship', 'assignment', 'work_for_hire', 'licence_in', 'commissioned', 'other')),
  status          TEXT NOT NULL DEFAULT 'asserted' CHECK (status IN ('asserted', 'verified', 'disputed', 'rejected', 'withdrawn')),
  territories     TEXT[] NOT NULL DEFAULT '{WORLD}' CHECK (cardinality(territories) >= 1),
  effective_from  DATE,
  effective_to    DATE,
  notes           TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 2000),
  verified_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  verified_at     TIMESTAMPTZ,
  created_by      UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id),
  FOREIGN KEY (holder_id, tenant_id) REFERENCES rights_holders(id, tenant_id),
  CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
  CHECK (status <> 'verified' OR (verified_by IS NOT NULL AND verified_at IS NOT NULL))
);
CREATE INDEX idx_claims_subject ON ownership_claims (subject_id, right_type);
CREATE TRIGGER ownership_claims_updated_at BEFORE UPDATE ON ownership_claims FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Verified shares for one (subject, right) over overlapping periods can never exceed 100%.
CREATE FUNCTION enforce_verified_claims_within_100() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_total INT;
BEGIN
  IF NEW.status <> 'verified' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('claims:' || NEW.subject_id::text || ':' || NEW.right_type, 0));
  SELECT COALESCE(sum(c.share_bp), 0) INTO v_total FROM ownership_claims c
   WHERE c.subject_id = NEW.subject_id AND c.right_type = NEW.right_type AND c.status = 'verified' AND c.id <> NEW.id
     AND daterange(c.effective_from, c.effective_to, '[]') && daterange(NEW.effective_from, NEW.effective_to, '[]');
  IF v_total + NEW.share_bp > 10000 THEN
    RAISE EXCEPTION 'verified % shares would total % bp (max 10000)', NEW.right_type, v_total + NEW.share_bp
      USING ERRCODE = 'check_violation', CONSTRAINT = 'claims_over_allocated';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION enforce_verified_claims_within_100() FROM PUBLIC;
CREATE TRIGGER ownership_claims_100 BEFORE INSERT OR UPDATE OF status, share_bp, effective_from, effective_to ON ownership_claims
  FOR EACH ROW EXECUTE FUNCTION enforce_verified_claims_within_100();

-- ------------------------------------------------------------- agreements ---
-- Immutable terms. A change is a new agreement that supersedes the old one.
CREATE TABLE license_agreements (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL,
  agreement_type         TEXT NOT NULL CHECK (agreement_type IN
                           ('publishing', 'master', 'sync', 'sample', 'feature', 'producer', 'work_for_hire', 'commission', 'distribution', 'other')),
  title                  TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  counterparty_holder_id UUID NOT NULL,
  effective_from         DATE NOT NULL,
  effective_to           DATE,
  territories            TEXT[] NOT NULL DEFAULT '{WORLD}' CHECK (cardinality(territories) >= 1),
  permitted_uses         TEXT[] NOT NULL DEFAULT '{}',
  -- Machine-readable restrictions the clearance engine reads, e.g. {"noncommercial": true, "noAiTraining": true}.
  restrictions           JSONB NOT NULL DEFAULT '{}'::jsonb,
  terms_summary          TEXT NOT NULL DEFAULT '' CHECK (char_length(terms_summary) <= 10000),
  status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'terminated', 'superseded')),
  supersedes_id          UUID,
  created_by             UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (counterparty_holder_id, tenant_id) REFERENCES rights_holders(id, tenant_id),
  FOREIGN KEY (supersedes_id, tenant_id) REFERENCES license_agreements(id, tenant_id),
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  CHECK (pg_column_size(restrictions) <= 16384)
);

-- ----------------------------------------------------------------- grants ---
CREATE TABLE rights_grants (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL,
  subject_id         UUID NOT NULL,
  right_type         TEXT NOT NULL CHECK (right_type IN ('composition', 'recording', 'lyrics', 'voice', 'likeness', 'artwork', 'video')),
  licensor_holder_id UUID NOT NULL,
  licensee_holder_id UUID,            -- NULL = the tenant itself
  agreement_id       UUID,
  usage_scope        TEXT[] NOT NULL CHECK (cardinality(usage_scope) >= 1),
  territories        TEXT[] NOT NULL DEFAULT '{WORLD}' CHECK (cardinality(territories) >= 1),
  valid_from         DATE NOT NULL,
  valid_to           DATE,
  exclusive          BOOLEAN NOT NULL DEFAULT false,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
  created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id),
  FOREIGN KEY (licensor_holder_id, tenant_id) REFERENCES rights_holders(id, tenant_id),
  FOREIGN KEY (licensee_holder_id, tenant_id) REFERENCES rights_holders(id, tenant_id),
  FOREIGN KEY (agreement_id, tenant_id) REFERENCES license_agreements(id, tenant_id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX idx_grants_subject ON rights_grants (subject_id, right_type);
CREATE TRIGGER rights_grants_updated_at BEFORE UPDATE ON rights_grants FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Two ACTIVE exclusive grants of the same right over overlapping periods and
-- territories (or any shared territory / WORLD) is a conflict the DB refuses.
CREATE FUNCTION enforce_no_exclusive_conflict() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT (NEW.exclusive AND NEW.status = 'active') THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('grants:' || NEW.subject_id::text || ':' || NEW.right_type, 0));
  IF EXISTS (
    SELECT 1 FROM rights_grants g
     WHERE g.subject_id = NEW.subject_id AND g.right_type = NEW.right_type AND g.exclusive AND g.status = 'active' AND g.id <> NEW.id
       AND daterange(g.valid_from, g.valid_to, '[]') && daterange(NEW.valid_from, NEW.valid_to, '[]')
       AND (g.territories && NEW.territories OR 'WORLD' = ANY (g.territories) OR 'WORLD' = ANY (NEW.territories))
       AND g.usage_scope && NEW.usage_scope) THEN
    RAISE EXCEPTION 'an overlapping exclusive grant of % already exists for this subject', NEW.right_type
      USING ERRCODE = 'check_violation', CONSTRAINT = 'exclusive_grant_conflict';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION enforce_no_exclusive_conflict() FROM PUBLIC;
CREATE TRIGGER rights_grants_exclusive BEFORE INSERT OR UPDATE ON rights_grants FOR EACH ROW EXECUTE FUNCTION enforce_no_exclusive_conflict();

-- --------------------------------------------------------------- consents ---
-- Voice / likeness consent from the PERSON concerned. Distinct from ownership.
-- AI training and AI synthesis are separate, explicit permissions.
CREATE TABLE consent_records (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL,
  holder_id            UUID NOT NULL,   -- the person consenting
  subject_id           UUID,            -- NULL = general consent, not tied to one work
  consent_kind         TEXT NOT NULL CHECK (consent_kind IN ('voice', 'likeness', 'name')),
  permitted_uses       TEXT[] NOT NULL DEFAULT '{}',
  territories          TEXT[] NOT NULL DEFAULT '{WORLD}' CHECK (cardinality(territories) >= 1),
  ai_training_permitted  BOOLEAN NOT NULL DEFAULT false,
  ai_synthesis_permitted BOOLEAN NOT NULL DEFAULT false,
  valid_from           DATE NOT NULL,
  valid_to             DATE,
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  revoked_at           TIMESTAMPTZ,
  evidence_record_id   UUID NOT NULL,   -- a consent with no evidence is not consent
  created_by           UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (holder_id, tenant_id) REFERENCES rights_holders(id, tenant_id),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id),
  FOREIGN KEY (evidence_record_id, tenant_id) REFERENCES evidence_records(id, tenant_id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK (status <> 'revoked' OR revoked_at IS NOT NULL)
);
ALTER TABLE artist_persona_references
  ADD FOREIGN KEY (consent_record_id, tenant_id) REFERENCES consent_records(id, tenant_id);

-- ---------------------------------------------------------- royalty splits ---
CREATE TABLE royalty_split_sets (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      UUID NOT NULL,
  subject_id     UUID NOT NULL,
  split_kind     TEXT NOT NULL CHECK (split_kind IN ('composition_publishing', 'master_recording', 'video', 'other')),
  version        INT NOT NULL DEFAULT 0,
  effective_from DATE NOT NULL,
  effective_to   DATE,
  status         TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'superseded')),
  notes          TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 2000),
  created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (subject_id, version),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  -- Active sets for one subject+kind may never overlap in time.
  CONSTRAINT split_sets_no_overlap EXCLUDE USING gist (
    subject_id WITH =, split_kind WITH =, daterange(effective_from, effective_to, '[)') WITH &&) WHERE (status = 'active')
);
CREATE TRIGGER royalty_split_sets_version BEFORE INSERT ON royalty_split_sets FOR EACH ROW EXECUTE FUNCTION assign_next_version('subject_id');
CREATE TRIGGER royalty_split_sets_updated_at BEFORE UPDATE ON royalty_split_sets FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- allocation_group: shares are validated PER GROUP (e.g. 'writer' and 'publisher'
-- are each a 100% pool). A set with only one group is a single 100% pool.
CREATE TABLE royalty_split_allocations (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  split_set_id     UUID NOT NULL,
  holder_id        UUID NOT NULL,
  allocation_group TEXT NOT NULL DEFAULT 'default' CHECK (allocation_group ~ '^[a-z][a-z_]{0,29}$'),
  share_bp         INT NOT NULL CHECK (share_bp BETWEEN 1 AND 10000),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (split_set_id, allocation_group, holder_id),
  FOREIGN KEY (split_set_id, tenant_id) REFERENCES royalty_split_sets(id, tenant_id),
  FOREIGN KEY (holder_id, tenant_id) REFERENCES rights_holders(id, tenant_id)
);

-- Allocations can only be edited while the set is a draft.
CREATE FUNCTION enforce_split_set_draft() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_set UUID := COALESCE(NEW.split_set_id, OLD.split_set_id);
  v_status TEXT;
BEGIN
  SELECT status INTO v_status FROM royalty_split_sets WHERE id = v_set;
  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'split set % is %, its allocations are frozen', v_set, v_status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'split_set_not_draft';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION enforce_split_set_draft() FROM PUBLIC;
CREATE TRIGGER royalty_allocations_draft BEFORE INSERT OR UPDATE OR DELETE ON royalty_split_allocations FOR EACH ROW EXECUTE FUNCTION enforce_split_set_draft();

-- Activation: at least one allocation, and EVERY group totals exactly 100%.
CREATE FUNCTION enforce_split_set_valid_on_activation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  r RECORD;
  v_groups INT := 0;
BEGIN
  IF NEW.status = 'active' AND OLD.status = 'draft' THEN
    FOR r IN SELECT allocation_group, sum(share_bp)::int AS total FROM royalty_split_allocations WHERE split_set_id = NEW.id GROUP BY allocation_group LOOP
      v_groups := v_groups + 1;
      IF r.total <> 10000 THEN
        RAISE EXCEPTION 'allocation group "%" totals % bp, must total exactly 10000', r.allocation_group, r.total
          USING ERRCODE = 'check_violation', CONSTRAINT = 'split_group_not_100';
      END IF;
    END LOOP;
    IF v_groups = 0 THEN
      RAISE EXCEPTION 'a split set needs at least one allocation' USING ERRCODE = 'check_violation', CONSTRAINT = 'split_set_empty';
    END IF;
  ELSIF OLD.status <> 'draft' AND NOT (OLD.status = 'active' AND NEW.status = 'superseded') THEN
    RAISE EXCEPTION 'split set status cannot change from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'split_set_transition';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION enforce_split_set_valid_on_activation() FROM PUBLIC;
CREATE TRIGGER royalty_split_sets_activation BEFORE UPDATE OF status ON royalty_split_sets FOR EACH ROW EXECUTE FUNCTION enforce_split_set_valid_on_activation();

-- ---------------------------------------------------- model licence terms ---
-- What the AI provider's terms say, recorded per tenant per model version.
-- commercial_use and output_ownership are deliberately SEPARATE columns:
-- permission to use outputs commercially is not a statement of who owns them.
CREATE TABLE model_license_versions (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  provider           TEXT NOT NULL CHECK (char_length(provider) BETWEEN 1 AND 100),
  model_name         TEXT NOT NULL CHECK (char_length(model_name) BETWEEN 1 AND 150),
  model_version      TEXT NOT NULL CHECK (char_length(model_version) BETWEEN 1 AND 100),
  license_name       TEXT NOT NULL CHECK (char_length(license_name) BETWEEN 1 AND 200),
  terms_url          TEXT CHECK (char_length(terms_url) <= 1000),
  commercial_use     TEXT NOT NULL CHECK (commercial_use IN ('permitted', 'restricted', 'prohibited', 'unknown')),
  output_ownership   TEXT NOT NULL CHECK (output_ownership IN ('user', 'provider', 'shared', 'unclear', 'none_claimed')),
  attribution_required BOOLEAN NOT NULL DEFAULT false,
  restrictions       JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(restrictions) <= 16384),
  valid_from         DATE NOT NULL,
  valid_to           DATE,
  evidence_record_id UUID,
  created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (tenant_id, provider, model_name, model_version, valid_from),
  FOREIGN KEY (evidence_record_id, tenant_id) REFERENCES evidence_records(id, tenant_id),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);

-- ------------------------------------------------------------- provenance ---
-- How an AI-generated asset came to exist. Immutable; fingerprint is computed
-- by the database so a stored record can be checked for tampering.
CREATE TABLE generation_provenance (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL,
  subject_id             UUID NOT NULL,
  media_asset_version_id UUID,
  provider               TEXT NOT NULL CHECK (char_length(provider) BETWEEN 1 AND 100),
  model_name             TEXT NOT NULL CHECK (char_length(model_name) BETWEEN 1 AND 150),
  model_version          TEXT NOT NULL CHECK (char_length(model_version) BETWEEN 1 AND 100),
  model_license_version_id UUID,
  source_inputs          JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(source_inputs) <= 65536),
  parameters             JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (pg_column_size(parameters) <= 65536),
  human_involvement      TEXT NOT NULL DEFAULT '' CHECK (char_length(human_involvement) <= 2000),
  generated_at           TIMESTAMPTZ NOT NULL,
  agent_run_id           UUID,
  fingerprint            BYTEA NOT NULL,
  created_by             UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id),
  FOREIGN KEY (media_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id),
  FOREIGN KEY (model_license_version_id, tenant_id) REFERENCES model_license_versions(id, tenant_id),
  FOREIGN KEY (agent_run_id, tenant_id) REFERENCES agent_runs(id, tenant_id)
);
CREATE FUNCTION provenance_fingerprint() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.fingerprint := digest(convert_to(jsonb_build_object(
      'subject', NEW.subject_id, 'asset', NEW.media_asset_version_id, 'provider', NEW.provider, 'model', NEW.model_name,
      'version', NEW.model_version, 'licence', NEW.model_license_version_id, 'inputs', NEW.source_inputs,
      'params', NEW.parameters, 'generated_at', EXTRACT(EPOCH FROM NEW.generated_at)::text)::text, 'UTF8'), 'sha256');
  RETURN NEW;
END $$;
CREATE TRIGGER generation_provenance_fp BEFORE INSERT ON generation_provenance FOR EACH ROW EXECUTE FUNCTION provenance_fingerprint();

-- --------------------------------------------------------------- disputes ---
CREATE TABLE rights_disputes (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID NOT NULL,
  subject_id        UUID NOT NULL,
  right_type        TEXT CHECK (right_type IN ('composition', 'recording', 'lyrics', 'voice', 'likeness', 'artwork', 'video')),
  claim_id          UUID,
  raised_by_holder_id UUID,
  reason            TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 5000),
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'under_review', 'resolved', 'dismissed')),
  resolution        TEXT CHECK (char_length(resolution) <= 5000),
  opened_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  resolved_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  opened_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at       TIMESTAMPTZ,
  UNIQUE (id, tenant_id),
  FOREIGN KEY (subject_id, tenant_id) REFERENCES rights_subjects(id, tenant_id),
  FOREIGN KEY (claim_id, tenant_id) REFERENCES ownership_claims(id, tenant_id),
  FOREIGN KEY (raised_by_holder_id, tenant_id) REFERENCES rights_holders(id, tenant_id),
  CHECK (status NOT IN ('resolved', 'dismissed') OR (resolution IS NOT NULL AND resolved_by IS NOT NULL AND resolved_at IS NOT NULL))
);
CREATE INDEX idx_disputes_subject ON rights_disputes (subject_id) WHERE status IN ('open', 'under_review');

-- ---------------------------------------------------------- evidence links ---
-- Which evidence supports which rights record. Exactly one target per link.
CREATE TABLE rights_evidence_links (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL,
  evidence_record_id UUID NOT NULL,
  claim_id           UUID,
  grant_id           UUID,
  agreement_id       UUID,
  contribution_id    UUID,
  dispute_id         UUID,
  provenance_id      UUID,
  created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (evidence_record_id, tenant_id) REFERENCES evidence_records(id, tenant_id),
  FOREIGN KEY (claim_id, tenant_id) REFERENCES ownership_claims(id, tenant_id),
  FOREIGN KEY (grant_id, tenant_id) REFERENCES rights_grants(id, tenant_id),
  FOREIGN KEY (agreement_id, tenant_id) REFERENCES license_agreements(id, tenant_id),
  FOREIGN KEY (contribution_id, tenant_id) REFERENCES creative_contributions(id, tenant_id),
  FOREIGN KEY (dispute_id, tenant_id) REFERENCES rights_disputes(id, tenant_id),
  FOREIGN KEY (provenance_id, tenant_id) REFERENCES generation_provenance(id, tenant_id),
  CHECK (num_nonnulls(claim_id, grant_id, agreement_id, contribution_id, dispute_id, provenance_id) = 1)
);
CREATE UNIQUE INDEX uq_evidence_link ON rights_evidence_links (evidence_record_id, claim_id, grant_id, agreement_id, contribution_id, dispute_id, provenance_id) NULLS NOT DISTINCT;

-- Bumps every subject a holder is connected to (their agreements / consents changed).
CREATE FUNCTION rights_touch_holder(p_holder UUID) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  UPDATE rights_subjects SET rights_revision = rights_revision + 1
   WHERE id IN (SELECT subject_id FROM creative_contributions WHERE holder_id = p_holder
                UNION SELECT subject_id FROM ownership_claims WHERE holder_id = p_holder
                UNION SELECT subject_id FROM rights_grants WHERE licensor_holder_id = p_holder OR licensee_holder_id = p_holder)
$$;
REVOKE ALL ON FUNCTION rights_touch_holder(UUID) FROM PUBLIC;

-- ------------------------------------------------- revision bump triggers ---
-- Any change to rights data bumps the subject's revision, invalidating clearances.
CREATE FUNCTION rights_bump_subject() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM rights_touch_subject(NEW.subject_id);
  RETURN NEW;
END $$;
CREATE TRIGGER ownership_claims_bump AFTER INSERT OR UPDATE ON ownership_claims FOR EACH ROW EXECUTE FUNCTION rights_bump_subject();
CREATE TRIGGER rights_grants_bump AFTER INSERT OR UPDATE ON rights_grants FOR EACH ROW EXECUTE FUNCTION rights_bump_subject();
CREATE TRIGGER creative_contributions_bump AFTER INSERT OR UPDATE ON creative_contributions FOR EACH ROW EXECUTE FUNCTION rights_bump_subject();
CREATE TRIGGER rights_disputes_bump AFTER INSERT OR UPDATE ON rights_disputes FOR EACH ROW EXECUTE FUNCTION rights_bump_subject();
CREATE TRIGGER generation_provenance_bump AFTER INSERT ON generation_provenance FOR EACH ROW EXECUTE FUNCTION rights_bump_subject();
CREATE TRIGGER royalty_split_sets_bump AFTER INSERT OR UPDATE ON royalty_split_sets FOR EACH ROW EXECUTE FUNCTION rights_bump_subject();

CREATE FUNCTION rights_bump_holder_via_agreement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM rights_touch_holder(NEW.counterparty_holder_id);
  RETURN NEW;
END $$;
CREATE TRIGGER license_agreements_bump AFTER INSERT OR UPDATE ON license_agreements FOR EACH ROW EXECUTE FUNCTION rights_bump_holder_via_agreement();

CREATE FUNCTION rights_bump_via_consent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.subject_id IS NOT NULL THEN PERFORM rights_touch_subject(NEW.subject_id); END IF;
  PERFORM rights_touch_holder(NEW.holder_id);
  RETURN NEW;
END $$;
CREATE TRIGGER consent_records_bump AFTER INSERT OR UPDATE ON consent_records FOR EACH ROW EXECUTE FUNCTION rights_bump_via_consent();

-- A changed model licence affects every subject generated with it.
CREATE FUNCTION rights_bump_via_model_license() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM rights_touch_subject(p.subject_id) FROM generation_provenance p WHERE p.model_license_version_id = NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER model_license_versions_bump AFTER UPDATE ON model_license_versions FOR EACH ROW EXECUTE FUNCTION rights_bump_via_model_license();
