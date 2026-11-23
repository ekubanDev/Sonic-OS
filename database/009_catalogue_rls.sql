-- =============================================================================
-- 009_catalogue_rls — grants, row-level security, immutability and permissions
-- for the catalogue tables created in 008.
-- Same model as 003/006: sonic_app gets least-privilege column grants; every
-- table is tenant-filtered and FORCEd.
-- =============================================================================

GRANT SELECT, INSERT ON artists, musical_works, recordings, audiovisual_works, media_assets, releases TO sonic_app;
GRANT UPDATE (name, artist_type, bio, status) ON artists TO sonic_app;
GRANT UPDATE (title, iswc, language, status) ON musical_works TO sonic_app;
GRANT UPDATE (title, work_id, artist_id, isrc, status) ON recordings TO sonic_app;
GRANT UPDATE (title, video_kind, recording_id, artist_id, status) ON audiovisual_works TO sonic_app;
GRANT UPDATE (name, status) ON media_assets TO sonic_app;
-- 'authorized' is unreachable through these grants (authorized_by is not
-- grantable and the CHECK requires it); release authorization is a guarded,
-- human-controlled path added with the rights clearance work.
GRANT UPDATE (title, release_type, artist_id, planned_release_date, status) ON releases TO sonic_app;

-- Append-only versions.
GRANT SELECT, INSERT ON composition_versions, recording_versions, artist_persona_references TO sonic_app;
GRANT SELECT, INSERT ON artist_personas TO sonic_app;
GRANT UPDATE (status) ON artist_personas TO sonic_app;  -- guidelines themselves are immutable

-- File versions: content identity is immutable; only the quarantine lifecycle moves.
GRANT SELECT, INSERT ON media_asset_versions TO sonic_app;
GRANT UPDATE (status, object_key, detected_mime, verified_at, rejection_reason) ON media_asset_versions TO sonic_app;
CREATE TRIGGER media_asset_versions_terminal BEFORE UPDATE ON media_asset_versions FOR EACH ROW
  EXECUTE FUNCTION forbid_terminal_state_change('verified', 'rejected');

-- Track lists may be edited only while the release is still a draft.
GRANT SELECT, INSERT, DELETE ON release_tracks TO sonic_app;
CREATE FUNCTION enforce_release_draft_for_tracks() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_release UUID := COALESCE(NEW.release_id, OLD.release_id);
  v_status  TEXT;
BEGIN
  SELECT status INTO v_status FROM releases WHERE id = v_release;
  IF v_status IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'release % is %, its track list is frozen', v_release, v_status
      USING ERRCODE = 'check_violation', CONSTRAINT = 'release_not_draft';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
REVOKE ALL ON FUNCTION enforce_release_draft_for_tracks() FROM PUBLIC;
CREATE TRIGGER release_tracks_draft_only BEFORE INSERT OR DELETE ON release_tracks FOR EACH ROW EXECUTE FUNCTION enforce_release_draft_for_tracks();

-- projects already granted in 003; allow the new creative-project fields.
GRANT UPDATE (artist_id, project_type, brief, target_date) ON projects TO sonic_app;

-- ------------------------------------------------------------------- RLS ---
DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'artists', 'artist_personas', 'musical_works', 'composition_versions', 'recordings', 'audiovisual_works',
    'media_assets', 'media_asset_versions', 'recording_versions', 'artist_persona_references', 'releases', 'release_tracks'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())',
      t || '_tenant', t);
  END LOOP;
END $$;

-- ----------------------------------------------------------- permissions ---
INSERT INTO permissions (key, description) VALUES
  ('catalogue:read',    'View artists, works, recordings, videos and releases'),
  ('catalogue:write',   'Create and edit catalogue entries'),
  ('catalogue:archive', 'Archive catalogue entries'),
  ('media:upload',      'Upload media files'),
  ('media:download',    'Download verified media files'),
  ('releases:manage',   'Create and edit releases (does not authorise release)')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_key)
SELECT r.id, p.key FROM roles r JOIN permissions p ON
  CASE r.key
    WHEN 'owner'   THEN p.key IN ('catalogue:read', 'catalogue:write', 'catalogue:archive', 'media:upload', 'media:download', 'releases:manage')
    WHEN 'admin'   THEN p.key IN ('catalogue:read', 'catalogue:write', 'catalogue:archive', 'media:upload', 'media:download', 'releases:manage')
    WHEN 'manager' THEN p.key IN ('catalogue:read', 'catalogue:write', 'catalogue:archive', 'media:upload', 'media:download', 'releases:manage')
    WHEN 'creator' THEN p.key IN ('catalogue:read', 'catalogue:write', 'media:upload', 'media:download')
    WHEN 'viewer'  THEN p.key IN ('catalogue:read')
    ELSE false
  END
WHERE r.tenant_id IS NULL
ON CONFLICT DO NOTHING;
