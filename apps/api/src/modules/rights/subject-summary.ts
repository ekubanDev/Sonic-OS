import { Errors } from '../../common/errors';
import type { Tx } from '../../database/database.service';

const D = (c: string) => `to_char(${c}, 'YYYY-MM-DD')`;

/**
 * Everything recorded about one rights subject (claims, grants, contributions,
 * evidence index, disputes, samples, splits, provenance, consents). Shared by the
 * REST API and the Rights Verifier's read-only tools so both always see the same
 * facts. Runs under the caller's RLS context: another tenant's subject is "not found".
 */
export async function loadSubjectSummary(tx: Tx, id: string) {
  const s = await mustRow(tx,
    `SELECT s.id, s.subject_kind AS "kind", s.rights_revision AS "rightsRevision",
            COALESCE(w.title, rec.title, av.title, ma.name, ar.name) AS title,
            s.work_id AS "workId", s.recording_id AS "recordingId", s.audiovisual_work_id AS "audiovisualWorkId", s.media_asset_id AS "mediaAssetId", s.artist_id AS "artistId"
       FROM rights_subjects s LEFT JOIN musical_works w ON w.id = s.work_id LEFT JOIN recordings rec ON rec.id = s.recording_id
       LEFT JOIN audiovisual_works av ON av.id = s.audiovisual_work_id LEFT JOIN media_assets ma ON ma.id = s.media_asset_id LEFT JOIN artists ar ON ar.id = s.artist_id WHERE s.id = $1`, [id], 'Rights subject');
  // Sequential on purpose: a pg client runs one query at a time (concurrent calls are deprecated).
  const claims = await tx.many(`SELECT c.id, c.right_type AS "rightType", c.holder_id AS "holderId", h.legal_name AS "holderName", c.share_bp AS "shareBp", c.basis, c.status, c.territories,
                    ${D('c.effective_from')} AS "effectiveFrom", ${D('c.effective_to')} AS "effectiveTo", c.verified_at AS "verifiedAt"
               FROM ownership_claims c JOIN rights_holders h ON h.id = c.holder_id WHERE c.subject_id = $1 ORDER BY c.right_type, c.created_at`, [id]);
  const contributions = await tx.many(`SELECT c.id, c.holder_id AS "holderId", h.legal_name AS "holderName", c.contribution_role AS "role", c.creation_mode AS "creationMode", c.description, c.status
               FROM creative_contributions c JOIN rights_holders h ON h.id = c.holder_id WHERE c.subject_id = $1 ORDER BY c.created_at`, [id]);
  const grants = await tx.many(`SELECT g.id, g.right_type AS "rightType", g.licensor_holder_id AS "licensorHolderId", g.licensee_holder_id AS "licenseeHolderId", g.usage_scope AS "usageScope", g.territories,
                    ${D('g.valid_from')} AS "validFrom", ${D('g.valid_to')} AS "validTo", g.exclusive, g.status FROM rights_grants g WHERE g.subject_id = $1 ORDER BY g.created_at`, [id]);
  const evidence = await tx.many('SELECT id, seq::int, evidence_kind AS "evidenceKind", title, document_date AS "documentDate", created_at AS "createdAt", encode(content_sha256, \'hex\') AS "contentSha256" FROM evidence_records WHERE subject_id = $1 ORDER BY seq', [id]);
  const disputes = await tx.many('SELECT id, right_type AS "rightType", reason, status, resolution, opened_at AS "openedAt", resolved_at AS "resolvedAt" FROM rights_disputes WHERE subject_id = $1 ORDER BY opened_at DESC', [id]);
  const samples = await tx.many('SELECT id, declaration_kind AS "declarationKind", source_title AS "sourceTitle", source_artist AS "sourceArtist", status, license_agreement_id AS "licenseAgreementId" FROM sample_declarations WHERE subject_id = $1', [id]);
  const splits = await tx.many(`SELECT p.id, p.version, p.split_kind AS "splitKind", p.status, ${D('p.effective_from')} AS "effectiveFrom", ${D('p.effective_to')} AS "effectiveTo",
                    COALESCE((SELECT json_agg(json_build_object('holderId', x.holder_id, 'holderName', h.legal_name, 'group', x.allocation_group, 'shareBp', x.share_bp) ORDER BY x.allocation_group, x.share_bp DESC)
                                FROM royalty_split_allocations x JOIN rights_holders h ON h.id = x.holder_id WHERE x.split_set_id = p.id), '[]') AS allocations
               FROM royalty_split_sets p WHERE p.subject_id = $1 ORDER BY p.version DESC`, [id]);
  const provenance = await tx.many(`SELECT p.id, p.provider, p.model_name AS "modelName", p.model_version AS "modelVersion", p.generated_at AS "generatedAt", p.human_involvement AS "humanInvolvement",
                    p.source_inputs AS "sourceInputs", p.parameters, encode(p.fingerprint, 'hex') AS fingerprint, p.agent_run_id AS "agentRunId",
                    l.id AS "licenseId", l.license_name AS "licenseName", l.commercial_use AS "commercialUse", l.output_ownership AS "outputOwnership"
               FROM generation_provenance p LEFT JOIN model_license_versions l ON l.id = p.model_license_version_id WHERE p.subject_id = $1 ORDER BY p.generated_at DESC`, [id]);
  const consents = await tx.many(`SELECT id, holder_id AS "holderId", consent_kind AS "consentKind", status, ai_synthesis_permitted AS "aiSynthesisPermitted", ai_training_permitted AS "aiTrainingPermitted",
                    ${D('valid_from')} AS "validFrom", ${D('valid_to')} AS "validTo" FROM consent_records WHERE subject_id = $1 ORDER BY created_at DESC`, [id]);
  return { ...s, claims, contributions, grants, evidence, disputes, samples, splits, provenance, consents };
}

async function mustRow(tx: Tx, sql: string, params: unknown[], what: string): Promise<Record<string, unknown>> {
  const r = await tx.maybeOne<Record<string, unknown>>(sql, params);
  if (!r) throw Errors.notFound(what);
  return r;
}
