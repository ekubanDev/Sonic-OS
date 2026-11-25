-- =============================================================================
-- 020_rights_dependency_coverage — Module 04, Step 0.
--
-- Audit result: the 011/014 triggers bump a subject's rights_revision (and so stale its
-- clearance, and now invalidate dependent release authorizations) for claims, grants,
-- contributions, disputes, provenance, splits, samples, agreements, consents, model
-- licences and evidence. These changes ALSO affect what is being released but did not:
--   1. a rights holder edited (archived, renamed, marked/unmarked as the workspace itself)
--   2. a new composition version (lyrics changed)
--   3. a new recording version, or a newly verified media asset version (audio changed)
--   4. a recording re-pointed to a different composition or artist
--   5. an artist persona reference authorisation changed
--   6. royalty allocations inserted
--   7. an originality assessment returning an adverse result AFTER clearance
-- (7) does not bump the revision: that would make the assessment itself instantly "stale"
-- (assessments record the revision they ran at). It stales the current clearance directly.
-- Deliberately NOT covered: rights_evidence_links (linking existing evidence adds support, never
-- removes it) and creating new draft items that no release depends on yet.
-- =============================================================================
CREATE OR REPLACE FUNCTION rights_touch_holder(p_holder UUID) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT rights_touch_subject(s.id) FROM (
    SELECT subject_id AS id FROM creative_contributions WHERE holder_id = p_holder
    UNION SELECT subject_id FROM ownership_claims WHERE holder_id = p_holder
    UNION SELECT subject_id FROM rights_grants WHERE licensor_holder_id = p_holder OR licensee_holder_id = p_holder
    UNION SELECT subject_id FROM consent_records WHERE holder_id = p_holder AND subject_id IS NOT NULL
    UNION SELECT p.subject_id FROM royalty_split_allocations a JOIN royalty_split_sets p ON p.id = a.split_set_id WHERE a.holder_id = p_holder
  ) s
$$;

CREATE FUNCTION rights_bump_holder_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM rights_touch_holder(NEW.id);
  RETURN NEW;
END $$;
CREATE TRIGGER rights_holders_bump AFTER UPDATE OF holder_type, legal_name, display_name, country, status, is_self ON rights_holders
  FOR EACH ROW EXECUTE FUNCTION rights_bump_holder_change();

-- Catalogue changes that alter WHAT is cleared.
CREATE FUNCTION rights_bump_catalogue_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'composition_versions' THEN
    PERFORM rights_touch_subject(s.id) FROM rights_subjects s WHERE s.work_id = NEW.work_id AND s.tenant_id = NEW.tenant_id;
  ELSIF TG_TABLE_NAME = 'recording_versions' THEN
    PERFORM rights_touch_subject(s.id) FROM rights_subjects s WHERE s.recording_id = NEW.recording_id AND s.tenant_id = NEW.tenant_id;
  ELSIF TG_TABLE_NAME = 'recordings' THEN
    PERFORM rights_touch_subject(s.id) FROM rights_subjects s
     WHERE s.tenant_id = NEW.tenant_id AND (s.recording_id = NEW.id OR s.work_id IN (OLD.work_id, NEW.work_id));
  ELSIF TG_TABLE_NAME = 'media_asset_versions' THEN
    PERFORM rights_touch_subject(s.id) FROM rights_subjects s JOIN media_assets a ON a.id = NEW.asset_id AND a.tenant_id = NEW.tenant_id
     WHERE s.tenant_id = NEW.tenant_id AND (s.media_asset_id = a.id OR s.work_id = a.work_id OR s.recording_id = a.recording_id
            OR s.audiovisual_work_id = a.audiovisual_work_id OR s.artist_id = a.artist_id);
  ELSIF TG_TABLE_NAME = 'artist_persona_references' THEN
    PERFORM rights_touch_subject(s.id) FROM rights_subjects s JOIN artist_personas p ON p.id = NEW.persona_id AND p.tenant_id = NEW.tenant_id
     WHERE s.tenant_id = NEW.tenant_id AND s.artist_id = p.artist_id;
  ELSIF TG_TABLE_NAME = 'royalty_split_allocations' THEN
    PERFORM rights_touch_subject(p.subject_id) FROM royalty_split_sets p WHERE p.id = NEW.split_set_id AND p.tenant_id = NEW.tenant_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER composition_versions_bump AFTER INSERT ON composition_versions FOR EACH ROW EXECUTE FUNCTION rights_bump_catalogue_change();
CREATE TRIGGER recording_versions_bump AFTER INSERT ON recording_versions FOR EACH ROW EXECUTE FUNCTION rights_bump_catalogue_change();
CREATE TRIGGER recordings_bump AFTER UPDATE OF work_id, artist_id ON recordings FOR EACH ROW
  WHEN (OLD.work_id IS DISTINCT FROM NEW.work_id OR OLD.artist_id IS DISTINCT FROM NEW.artist_id) EXECUTE FUNCTION rights_bump_catalogue_change();
CREATE TRIGGER media_asset_versions_bump AFTER UPDATE OF status ON media_asset_versions FOR EACH ROW
  WHEN (NEW.status = 'verified' AND OLD.status <> 'verified') EXECUTE FUNCTION rights_bump_catalogue_change();
CREATE TRIGGER artist_persona_references_bump AFTER INSERT OR UPDATE ON artist_persona_references FOR EACH ROW EXECUTE FUNCTION rights_bump_catalogue_change();
CREATE TRIGGER royalty_split_allocations_bump AFTER INSERT ON royalty_split_allocations FOR EACH ROW EXECUTE FUNCTION rights_bump_catalogue_change();

-- (7) An adverse originality finding invalidates an existing clearance without bumping the revision.
CREATE FUNCTION originality_adverse_result() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  UPDATE rights_clearances c SET status = 'stale'
   WHERE c.status = 'current' AND c.tenant_id = NEW.tenant_id
     AND c.subject_id = (SELECT a.subject_id FROM originality_assessments a WHERE a.id = NEW.assessment_id AND a.tenant_id = NEW.tenant_id);
  RETURN NEW;
END $$;
CREATE TRIGGER originality_results_adverse AFTER INSERT ON originality_results FOR EACH ROW
  WHEN (NEW.finding IN ('match_found', 'high_similarity', 'moderate_similarity', 'inconsistency', 'requirement_unmet')) EXECUTE FUNCTION originality_adverse_result();
REVOKE ALL ON FUNCTION originality_adverse_result() FROM PUBLIC;
