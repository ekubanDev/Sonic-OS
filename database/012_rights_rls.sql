-- =============================================================================
-- 012_rights_rls — grants, RLS and permissions for the rights schema (011).
-- Commercially significant records are append-only: the runtime role gets
-- INSERT, plus UPDATE only on workflow-state columns, never on the facts
-- (shares, holders, terms, hashes, provenance).
-- =============================================================================

GRANT SELECT, INSERT ON rights_subjects, evidence_records, rights_evidence_links, model_license_versions, generation_provenance TO sonic_app;

GRANT SELECT, INSERT ON rights_holders TO sonic_app;
GRANT UPDATE (holder_type, legal_name, display_name, email, country, status) ON rights_holders TO sonic_app;

GRANT SELECT, INSERT ON creative_contributions TO sonic_app;
GRANT UPDATE (status) ON creative_contributions TO sonic_app;

-- Share, holder and right type are immutable: correct a claim by withdrawing it and asserting a new one.
GRANT SELECT, INSERT ON ownership_claims TO sonic_app;
GRANT UPDATE (status, verified_by, verified_at, notes) ON ownership_claims TO sonic_app;

GRANT SELECT, INSERT ON license_agreements TO sonic_app;
GRANT UPDATE (status) ON license_agreements TO sonic_app;

GRANT SELECT, INSERT ON rights_grants TO sonic_app;
GRANT UPDATE (status) ON rights_grants TO sonic_app;

GRANT SELECT, INSERT ON consent_records TO sonic_app;
GRANT UPDATE (status, revoked_at) ON consent_records TO sonic_app;

GRANT SELECT, INSERT ON royalty_split_sets TO sonic_app;
GRANT UPDATE (status, effective_to, notes) ON royalty_split_sets TO sonic_app;
GRANT SELECT, INSERT, DELETE ON royalty_split_allocations TO sonic_app;

GRANT SELECT, INSERT ON rights_disputes TO sonic_app;
GRANT UPDATE (status, resolution, resolved_by, resolved_at) ON rights_disputes TO sonic_app;

-- The revision-bump helpers are definer functions called by triggers (which run as the app role).
GRANT EXECUTE ON FUNCTION rights_touch_subject(UUID), rights_touch_holder(UUID), verify_rights_evidence() TO sonic_app;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'rights_subjects', 'rights_holders', 'evidence_records', 'creative_contributions', 'ownership_claims', 'license_agreements',
    'rights_grants', 'consent_records', 'royalty_split_sets', 'royalty_split_allocations', 'model_license_versions',
    'generation_provenance', 'rights_disputes', 'rights_evidence_links'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())',
      t || '_tenant', t);
  END LOOP;
END $$;

-- ----------------------------------------------------------- permissions ---
-- Rights and contracts are sensitive IP/financial records: creators and viewers have no rights:read.
INSERT INTO permissions (key, description) VALUES
  ('rights:read',        'View rights holders, claims, agreements, evidence and clearances'),
  ('rights:write',       'Record holders, claims, agreements, grants, contributions and evidence'),
  ('rights:review',      'Verify claims, resolve disputes and decide clearance reviews'),
  ('consent:manage',     'Record and revoke voice, likeness and name consents'),
  ('originality:read',   'View originality assessments'),
  ('originality:run',    'Run originality assessments'),
  ('releases:authorize', 'Authorise a release (a separate human decision from rights clearance)')
ON CONFLICT (key) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_key)
SELECT r.id, p.key FROM roles r JOIN permissions p ON
  CASE r.key
    WHEN 'owner'   THEN p.key IN ('rights:read', 'rights:write', 'rights:review', 'consent:manage', 'originality:read', 'originality:run', 'releases:authorize')
    WHEN 'admin'   THEN p.key IN ('rights:read', 'rights:write', 'consent:manage', 'originality:read', 'originality:run')
    WHEN 'manager' THEN p.key IN ('rights:read', 'rights:write', 'rights:review', 'consent:manage', 'originality:read', 'originality:run', 'releases:authorize')
    WHEN 'creator' THEN p.key IN ('originality:read', 'originality:run')
    ELSE false
  END
WHERE r.tenant_id IS NULL
ON CONFLICT DO NOTHING;
