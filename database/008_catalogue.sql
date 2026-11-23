-- =============================================================================
-- 008_catalogue — Module 03: creative catalogue.
--
-- Keeps four things distinct (they carry different rights):
--   musical_works      the composition (song as written: melody, lyrics)
--   recordings         a sound recording of a work (a performance, fixed)
--   audiovisual_works  a video / visual work
--   media_assets       the FILES that represent any of the above
--
-- Rules shared by every table here:
--  * tenant_id NOT NULL; parent links are COMPOSITE (parent_id, tenant_id) FKs,
--    because plain FKs bypass RLS and could attach a row to another tenant.
--  * "Versions" are append-only; version numbers are assigned by a trigger
--    under a per-parent lock, so concurrent writers cannot collide or skip.
--  * Nothing in the catalogue is deleted by the app role; use status = archived.
-- RLS, grants and permissions are in 009.
-- =============================================================================

-- Assigns NEW.version = max(version)+1 within the parent, ignoring any
-- client-supplied value. TG_ARGV[0] = parent column name. The advisory lock
-- serialises concurrent inserts for the same parent.
CREATE FUNCTION assign_next_version() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_parent TEXT := to_jsonb(NEW) ->> TG_ARGV[0];
  v_next   INT;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(TG_TABLE_NAME || ':' || v_parent, 0));
  EXECUTE format('SELECT COALESCE(max(version), 0) + 1 FROM %I WHERE %I = $1::uuid', TG_TABLE_NAME, TG_ARGV[0])
    INTO v_next USING v_parent;
  NEW.version := v_next;
  RETURN NEW;
END $$;

-- ----------------------------------------------------------------- artists ---
CREATE TABLE artists (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  artist_type TEXT NOT NULL CHECK (artist_type IN ('human', 'virtual', 'hybrid')),
  status      TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  bio         TEXT NOT NULL DEFAULT '' CHECK (char_length(bio) <= 5000),
  created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id)
);
CREATE UNIQUE INDEX uq_artists_name ON artists (tenant_id, lower(name)) WHERE status = 'active';
CREATE TRIGGER artists_updated_at BEFORE UPDATE ON artists FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Versioned identity guidelines for virtual / hybrid artists. Immutable: a
-- change in identity is a new version, so every release can be traced to the
-- guidelines in force when it was made.
CREATE TABLE artist_personas (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL,
  artist_id           UUID NOT NULL,
  version             INT NOT NULL DEFAULT 0,
  display_name        TEXT NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 200),
  persona_summary     TEXT NOT NULL CHECK (char_length(persona_summary) BETWEEN 1 AND 5000),
  identity_guidelines JSONB NOT NULL DEFAULT '{}'::jsonb,
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'retired')),
  created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (artist_id, version),
  FOREIGN KEY (artist_id, tenant_id) REFERENCES artists(id, tenant_id),
  CHECK (pg_column_size(identity_guidelines) <= 65536)
);
CREATE TRIGGER artist_personas_version BEFORE INSERT ON artist_personas FOR EACH ROW EXECUTE FUNCTION assign_next_version('artist_id');

-- ---------------------------------------------------------------- creative ---
CREATE TABLE musical_works (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title      TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  iswc       TEXT CHECK (iswc ~ '^T-?\d{3}\.?\d{3}\.?\d{3}-?\d$'),
  language   TEXT CHECK (language ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$'),
  status     TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id)
);
CREATE UNIQUE INDEX uq_musical_works_iswc ON musical_works (tenant_id, iswc) WHERE iswc IS NOT NULL;
CREATE TRIGGER musical_works_updated_at BEFORE UPDATE ON musical_works FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- A written state of the composition (lyrics / arrangement). Immutable.
-- Files for it (score, lead sheet) are media_asset_versions.
CREATE TABLE composition_versions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL,
  work_id    UUID NOT NULL,
  version    INT NOT NULL DEFAULT 0,
  lyrics     TEXT CHECK (char_length(lyrics) <= 50000),
  musical_key TEXT CHECK (char_length(musical_key) <= 20),
  tempo_bpm  NUMERIC(5, 1) CHECK (tempo_bpm > 0 AND tempo_bpm < 400),
  notes      TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 5000),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (work_id, version),
  FOREIGN KEY (work_id, tenant_id) REFERENCES musical_works(id, tenant_id)
);
CREATE TRIGGER composition_versions_version BEFORE INSERT ON composition_versions FOR EACH ROW EXECUTE FUNCTION assign_next_version('work_id');

CREATE TABLE recordings (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title      TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  work_id    UUID,  -- the composition performed (nullable: e.g. improvised / unknown)
  artist_id  UUID,
  isrc       TEXT CHECK (isrc ~ '^[A-Z]{2}[A-Z0-9]{3}\d{7}$'),
  status     TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (work_id, tenant_id) REFERENCES musical_works(id, tenant_id),
  FOREIGN KEY (artist_id, tenant_id) REFERENCES artists(id, tenant_id)
);
CREATE UNIQUE INDEX uq_recordings_isrc ON recordings (tenant_id, isrc) WHERE isrc IS NOT NULL;
CREATE INDEX idx_recordings_work ON recordings (work_id);
CREATE TRIGGER recordings_updated_at BEFORE UPDATE ON recordings FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE audiovisual_works (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title        TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  video_kind   TEXT NOT NULL CHECK (video_kind IN ('music_video', 'lyric_video', 'visualizer', 'performance', 'other')),
  recording_id UUID,
  artist_id    UUID,
  status       TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'archived')),
  created_by   UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (recording_id, tenant_id) REFERENCES recordings(id, tenant_id),
  FOREIGN KEY (artist_id, tenant_id) REFERENCES artists(id, tenant_id)
);
CREATE TRIGGER audiovisual_works_updated_at BEFORE UPDATE ON audiovisual_works FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------- media files ---
-- A media_asset is the logical file slot; each upload is an immutable version.
-- At most one subject link is set (a file represents one thing).
CREATE TABLE media_assets (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name                TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 300),
  asset_kind          TEXT NOT NULL CHECK (asset_kind IN ('audio', 'stem', 'video', 'image', 'lyrics', 'document', 'other')),
  work_id             UUID,
  recording_id        UUID,
  audiovisual_work_id UUID,
  artist_id           UUID,
  status              TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  created_by          UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (work_id, tenant_id) REFERENCES musical_works(id, tenant_id),
  FOREIGN KEY (recording_id, tenant_id) REFERENCES recordings(id, tenant_id),
  FOREIGN KEY (audiovisual_work_id, tenant_id) REFERENCES audiovisual_works(id, tenant_id),
  FOREIGN KEY (artist_id, tenant_id) REFERENCES artists(id, tenant_id),
  CHECK (num_nonnulls(work_id, recording_id, audiovisual_work_id, artist_id) <= 1)
);
CREATE INDEX idx_media_assets_recording ON media_assets (recording_id);
CREATE TRIGGER media_assets_updated_at BEFORE UPDATE ON media_assets FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Immutable file versions. Content identity (sha256, size) can never change.
-- Only the lifecycle may move: quarantined -> verified | rejected (terminal).
-- The object key must live under this tenant's prefix (enforced here, not just
-- in application code), so a bug cannot point a version at another tenant's object.
-- Layout: quarantine/t/<tenant>/... (untrusted, auto-expiring) and
-- assets/t/<tenant>/... (verified). The area comes first so one S3 lifecycle
-- rule (which matches literal prefixes) can expire all quarantine objects.
CREATE TABLE media_asset_versions (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL,
  asset_id         UUID NOT NULL,
  version          INT NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'quarantined' CHECK (status IN ('quarantined', 'verified', 'rejected')),
  object_key       TEXT NOT NULL,
  sha256           BYTEA NOT NULL CHECK (octet_length(sha256) = 32),
  size_bytes       BIGINT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 5368709120),
  declared_mime    TEXT NOT NULL CHECK (declared_mime ~ '^[a-z]+/[a-z0-9.+-]+$'),
  detected_mime    TEXT CHECK (detected_mime ~ '^[a-z]+/[a-z0-9.+-]+$'),
  original_filename TEXT CHECK (char_length(original_filename) <= 255),
  rejection_reason TEXT CHECK (char_length(rejection_reason) <= 500),
  created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_at      TIMESTAMPTZ,
  UNIQUE (id, tenant_id),
  UNIQUE (asset_id, version),
  FOREIGN KEY (asset_id, tenant_id) REFERENCES media_assets(id, tenant_id),
  CONSTRAINT media_version_key_in_tenant CHECK (
    object_key LIKE 'quarantine/t/' || tenant_id::text || '/%' OR object_key LIKE 'assets/t/' || tenant_id::text || '/%'),
  CONSTRAINT media_version_verified_complete CHECK (status <> 'verified' OR (detected_mime IS NOT NULL AND verified_at IS NOT NULL))
);
CREATE INDEX idx_media_versions_sha ON media_asset_versions (tenant_id, sha256);
CREATE TRIGGER media_asset_versions_version BEFORE INSERT ON media_asset_versions FOR EACH ROW EXECUTE FUNCTION assign_next_version('asset_id');

-- Versions of a recording: which verified file is the demo / mix / master.
CREATE TABLE recording_versions (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL,
  recording_id           UUID NOT NULL,
  version                INT NOT NULL DEFAULT 0,
  version_kind           TEXT NOT NULL CHECK (version_kind IN ('demo', 'mix', 'master', 'alternate')),
  media_asset_version_id UUID NOT NULL,
  duration_ms            INT CHECK (duration_ms > 0),
  notes                  TEXT NOT NULL DEFAULT '' CHECK (char_length(notes) <= 2000),
  created_by             UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (recording_id, version),
  FOREIGN KEY (recording_id, tenant_id) REFERENCES recordings(id, tenant_id),
  FOREIGN KEY (media_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id)
);
CREATE TRIGGER recording_versions_version BEFORE INSERT ON recording_versions FOR EACH ROW EXECUTE FUNCTION assign_next_version('recording_id');

-- Only a VERIFIED file may back a recording version (a quarantined or rejected
-- upload is never usable).
CREATE FUNCTION enforce_recording_version_asset_verified() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM media_asset_versions v WHERE v.id = NEW.media_asset_version_id AND v.tenant_id = NEW.tenant_id AND v.status = 'verified') THEN
    RAISE EXCEPTION 'media asset version % is not verified', NEW.media_asset_version_id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'asset_not_verified';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION enforce_recording_version_asset_verified() FROM PUBLIC;
CREATE TRIGGER recording_versions_asset_verified BEFORE INSERT ON recording_versions FOR EACH ROW EXECUTE FUNCTION enforce_recording_version_asset_verified();

-- Authorized visual / vocal / likeness references for a persona version.
-- consent_record_id is linked in the rights migration; until a consent covers
-- the reference, authorization_status stays 'unverified' and the clearance
-- engine treats it as unconsented.
CREATE TABLE artist_persona_references (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              UUID NOT NULL,
  persona_id             UUID NOT NULL,
  reference_kind         TEXT NOT NULL CHECK (reference_kind IN ('visual', 'vocal', 'likeness')),
  media_asset_version_id UUID NOT NULL,
  description            TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 1000),
  consent_record_id      UUID,
  authorization_status   TEXT NOT NULL DEFAULT 'unverified' CHECK (authorization_status IN ('unverified', 'authorized', 'revoked')),
  created_by             UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (persona_id, tenant_id) REFERENCES artist_personas(id, tenant_id),
  FOREIGN KEY (media_asset_version_id, tenant_id) REFERENCES media_asset_versions(id, tenant_id)
);

-- ---------------------------------------------------------------- releases ---
-- A release is a packaging of recordings. 'authorized' is a separate HUMAN
-- action (a later migration adds the guarded path); this module never
-- distributes anything.
CREATE TABLE releases (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title                 TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
  release_type          TEXT NOT NULL CHECK (release_type IN ('single', 'ep', 'album', 'compilation')),
  artist_id             UUID,
  planned_release_date  DATE,
  status                TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'in_review', 'authorized', 'archived')),
  authorized_by         UUID REFERENCES users(id) ON DELETE SET NULL,
  authorized_at         TIMESTAMPTZ,
  created_by            UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  FOREIGN KEY (artist_id, tenant_id) REFERENCES artists(id, tenant_id),
  CHECK (status <> 'authorized' OR (authorized_by IS NOT NULL AND authorized_at IS NOT NULL))
);
CREATE TRIGGER releases_updated_at BEFORE UPDATE ON releases FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE release_tracks (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    UUID NOT NULL,
  release_id   UUID NOT NULL,
  position     INT NOT NULL CHECK (position BETWEEN 1 AND 500),
  recording_id UUID NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, tenant_id),
  UNIQUE (release_id, position),
  UNIQUE (release_id, recording_id),
  FOREIGN KEY (release_id, tenant_id) REFERENCES releases(id, tenant_id),
  FOREIGN KEY (recording_id, tenant_id) REFERENCES recordings(id, tenant_id)
);

-- ----------------------------------------------- creative projects (extend) ---
-- `projects` (Module 01.2) already exists, is used by the projects API, the
-- agent tools and RLS tests. It IS the creative project; extend, don't duplicate.
ALTER TABLE projects
  ADD COLUMN artist_id    UUID,
  ADD COLUMN project_type TEXT NOT NULL DEFAULT 'general'
    CHECK (project_type IN ('general', 'single', 'ep', 'album', 'video', 'campaign')),
  ADD COLUMN brief        TEXT NOT NULL DEFAULT '' CHECK (char_length(brief) <= 10000),
  ADD COLUMN target_date  DATE,
  ADD FOREIGN KEY (artist_id, tenant_id) REFERENCES artists(id, tenant_id);
CREATE INDEX idx_projects_artist ON projects (artist_id);
