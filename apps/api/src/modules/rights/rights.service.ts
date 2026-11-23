import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mapDbError } from '../../common/db-errors';
import { Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { OWNER_ROLE_KEY } from '../rbac/permissions';

type Row = Record<string, unknown>;
const D = (c: string) => `to_char(${c}, 'YYYY-MM-DD')`;
const WORLD = ['WORLD'];

/**
 * Rights registry operations. Resource-level rules on top of route permissions:
 *  - the person who asserted a claim cannot verify it (unless a workspace owner);
 *  - changing which holder is "the workspace itself" needs rights:review;
 *  - evidence, claims, agreements, grants, consents are append-only: they are
 *    withdrawn/terminated/revoked, never edited or deleted.
 * Every write is audited. Rights changes bump the subject's revision (database
 * triggers), which invalidates its clearance automatically.
 */
@Injectable()
export class RightsService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  private run<T>(a: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.withContext({ userId: a.userId, tenantId: a.tenantId }, fn).catch(mapDbError);
  }
  private async rec(a: AuthContext, tx: Tx, action: string, type: string, id: string | undefined, client: ClientMeta, metadata: Record<string, unknown> = {}) {
    await this.audit.record(tx, { action, tenantId: a.tenantId, actorUserId: a.userId, targetType: type, targetId: id, metadata, client });
  }
  private async insert<T extends { id: string }>(a: AuthContext, tx: Tx, action: string, type: string, client: ClientMeta, sql: string, params: unknown[], meta: Record<string, unknown> = {}): Promise<T> {
    const row = await tx.savepoint(() => tx.one<T>(sql, params));
    await this.rec(a, tx, action, type, row.id, client, meta);
    return row;
  }
  private async must(tx: Tx, sql: string, params: unknown[], what: string) {
    const r = await tx.maybeOne<Row>(sql, params);
    if (!r) throw Errors.notFound(what);
    return r;
  }

  // -------------------------------------------------------------- subjects ---
  ensureSubject(a: AuthContext, dto: { kind: string; entityId: string }, client: ClientMeta) {
    const col = ({ work: 'work_id', recording: 'recording_id', audiovisual: 'audiovisual_work_id', asset: 'media_asset_id', artist: 'artist_id' } as Record<string, string>)[dto.kind];
    return this.run(a, async (tx) => {
      const existing = await tx.maybeOne<{ id: string }>(`SELECT id FROM rights_subjects WHERE ${col} = $1`, [dto.entityId]);
      if (existing) return { id: existing.id, created: false };
      const row = await this.insert<{ id: string }>(a, tx, 'rights_subject.created', 'rights_subject', client,
        `INSERT INTO rights_subjects (tenant_id, subject_kind, ${col}) VALUES ($1, $2, $3) RETURNING id`, [a.tenantId, dto.kind, dto.entityId]);
      return { id: row.id, created: true };
    });
  }

  /** Everything recorded about one subject: the data behind the Ownership, Provenance and Clearance screens. */
  subject(a: AuthContext, id: string) {
    return this.run(a, async (tx) => {
      const s = await this.must(tx,
        `SELECT s.id, s.subject_kind AS "kind", s.rights_revision AS "rightsRevision",
                COALESCE(w.title, rec.title, av.title, ma.name, ar.name) AS title,
                s.work_id AS "workId", s.recording_id AS "recordingId", s.audiovisual_work_id AS "audiovisualWorkId", s.media_asset_id AS "mediaAssetId", s.artist_id AS "artistId"
           FROM rights_subjects s LEFT JOIN musical_works w ON w.id = s.work_id LEFT JOIN recordings rec ON rec.id = s.recording_id
           LEFT JOIN audiovisual_works av ON av.id = s.audiovisual_work_id LEFT JOIN media_assets ma ON ma.id = s.media_asset_id LEFT JOIN artists ar ON ar.id = s.artist_id WHERE s.id = $1`, [id], 'Rights subject');
      const [claims, contributions, grants, evidence, disputes, samples, splits, provenance, consents] = await Promise.all([
        tx.many(`SELECT c.id, c.right_type AS "rightType", c.holder_id AS "holderId", h.legal_name AS "holderName", c.share_bp AS "shareBp", c.basis, c.status, c.territories,
                        ${D('c.effective_from')} AS "effectiveFrom", ${D('c.effective_to')} AS "effectiveTo", c.verified_at AS "verifiedAt"
                   FROM ownership_claims c JOIN rights_holders h ON h.id = c.holder_id WHERE c.subject_id = $1 ORDER BY c.right_type, c.created_at`, [id]),
        tx.many(`SELECT c.id, c.holder_id AS "holderId", h.legal_name AS "holderName", c.contribution_role AS "role", c.creation_mode AS "creationMode", c.description, c.status
                   FROM creative_contributions c JOIN rights_holders h ON h.id = c.holder_id WHERE c.subject_id = $1 ORDER BY c.created_at`, [id]),
        tx.many(`SELECT g.id, g.right_type AS "rightType", g.licensor_holder_id AS "licensorHolderId", g.licensee_holder_id AS "licenseeHolderId", g.usage_scope AS "usageScope", g.territories,
                        ${D('g.valid_from')} AS "validFrom", ${D('g.valid_to')} AS "validTo", g.exclusive, g.status FROM rights_grants g WHERE g.subject_id = $1 ORDER BY g.created_at`, [id]),
        tx.many('SELECT id, seq::int, evidence_kind AS "evidenceKind", title, document_date AS "documentDate", created_at AS "createdAt", encode(content_sha256, \'hex\') AS "contentSha256" FROM evidence_records WHERE subject_id = $1 ORDER BY seq', [id]),
        tx.many('SELECT id, right_type AS "rightType", reason, status, resolution, opened_at AS "openedAt", resolved_at AS "resolvedAt" FROM rights_disputes WHERE subject_id = $1 ORDER BY opened_at DESC', [id]),
        tx.many('SELECT id, declaration_kind AS "declarationKind", source_title AS "sourceTitle", source_artist AS "sourceArtist", status, license_agreement_id AS "licenseAgreementId" FROM sample_declarations WHERE subject_id = $1', [id]),
        tx.many(`SELECT p.id, p.version, p.split_kind AS "splitKind", p.status, ${D('p.effective_from')} AS "effectiveFrom", ${D('p.effective_to')} AS "effectiveTo",
                        COALESCE((SELECT json_agg(json_build_object('holderId', x.holder_id, 'holderName', h.legal_name, 'group', x.allocation_group, 'shareBp', x.share_bp) ORDER BY x.allocation_group, x.share_bp DESC)
                                    FROM royalty_split_allocations x JOIN rights_holders h ON h.id = x.holder_id WHERE x.split_set_id = p.id), '[]') AS allocations
                   FROM royalty_split_sets p WHERE p.subject_id = $1 ORDER BY p.version DESC`, [id]),
        tx.many(`SELECT p.id, p.provider, p.model_name AS "modelName", p.model_version AS "modelVersion", p.generated_at AS "generatedAt", p.human_involvement AS "humanInvolvement",
                        p.source_inputs AS "sourceInputs", p.parameters, encode(p.fingerprint, 'hex') AS fingerprint, p.agent_run_id AS "agentRunId",
                        l.id AS "licenseId", l.license_name AS "licenseName", l.commercial_use AS "commercialUse", l.output_ownership AS "outputOwnership"
                   FROM generation_provenance p LEFT JOIN model_license_versions l ON l.id = p.model_license_version_id WHERE p.subject_id = $1 ORDER BY p.generated_at DESC`, [id]),
        tx.many(`SELECT id, holder_id AS "holderId", consent_kind AS "consentKind", status, ai_synthesis_permitted AS "aiSynthesisPermitted", ai_training_permitted AS "aiTrainingPermitted",
                        ${D('valid_from')} AS "validFrom", ${D('valid_to')} AS "validTo" FROM consent_records WHERE subject_id = $1 ORDER BY created_at DESC`, [id]),
      ]);
      return { ...s, claims, contributions, grants, evidence, disputes, samples, splits, provenance, consents };
    });
  }

  // --------------------------------------------------------------- holders ---
  listHolders(a: AuthContext) {
    return this.run(a, (tx) => tx.many(`SELECT id, holder_type AS "holderType", legal_name AS "legalName", display_name AS "displayName", email, country, status, is_self AS "isSelf", created_at AS "createdAt" FROM rights_holders ORDER BY lower(legal_name) LIMIT 1000`));
  }
  createHolder(a: AuthContext, d: { holderType: string; legalName: string; displayName?: string; email?: string; country?: string }, client: ClientMeta) {
    return this.run(a, (tx) => this.insert(a, tx, 'rights_holder.created', 'rights_holder', client,
      'INSERT INTO rights_holders (tenant_id, holder_type, legal_name, display_name, email, country, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, legal_name AS "legalName"',
      [a.tenantId, d.holderType, d.legalName, d.displayName ?? null, d.email ?? null, d.country ?? null, a.userId]));
  }
  updateHolder(a: AuthContext, id: string, d: { legalName?: string; displayName?: string; email?: string; country?: string; status?: string; isSelf?: boolean }, client: ClientMeta) {
    if (d.isSelf !== undefined && !a.permissions.has('rights:review')) throw Errors.forbidden('Marking the workspace\'s own legal entity requires rights:review');
    return this.run(a, async (tx) => {
      await this.must(tx, 'SELECT id FROM rights_holders WHERE id = $1 FOR UPDATE', [id], 'Rights holder');
      if (d.isSelf === true) await tx.exec('UPDATE rights_holders SET is_self = false WHERE is_self AND id <> $1', [id]);
      await tx.savepoint(() => tx.exec(
        'UPDATE rights_holders SET legal_name = COALESCE($2, legal_name), display_name = COALESCE($3, display_name), email = COALESCE($4, email), country = COALESCE($5, country), status = COALESCE($6, status), is_self = COALESCE($7, is_self) WHERE id = $1',
        [id, d.legalName ?? null, d.displayName ?? null, d.email ?? null, d.country ?? null, d.status ?? null, d.isSelf ?? null]));
      await this.rec(a, tx, 'rights_holder.updated', 'rights_holder', id, client, { isSelf: d.isSelf });
      if (d.isSelf !== undefined) await tx.exec('SELECT rights_touch_holder($1)', [id]); // "self" changes what clearances conclude
      return { id };
    });
  }

  // ---------------------------------------------------------------- claims ---
  listClaims(a: AuthContext, subjectId?: string, status?: string) {
    return this.run(a, (tx) => tx.many(
      `SELECT c.id, c.subject_id AS "subjectId", c.right_type AS "rightType", c.holder_id AS "holderId", h.legal_name AS "holderName", c.share_bp AS "shareBp", c.basis, c.status, c.territories,
              ${D('c.effective_from')} AS "effectiveFrom", ${D('c.effective_to')} AS "effectiveTo", c.created_by AS "createdBy", c.verified_by AS "verifiedBy", c.verified_at AS "verifiedAt", c.created_at AS "createdAt"
         FROM ownership_claims c JOIN rights_holders h ON h.id = c.holder_id WHERE ($1::uuid IS NULL OR c.subject_id = $1) AND ($2::text IS NULL OR c.status = $2) ORDER BY c.created_at DESC LIMIT 500`, [subjectId ?? null, status ?? null]));
  }
  createClaim(a: AuthContext, d: { subjectId: string; rightType: string; holderId: string; shareBp: number; basis: string; territories?: string[]; effectiveFrom?: string; effectiveTo?: string; notes?: string }, client: ClientMeta) {
    return this.run(a, (tx) => this.insert(a, tx, 'ownership_claim.asserted', 'rights_subject', client,
      `INSERT INTO ownership_claims (tenant_id, subject_id, right_type, holder_id, share_bp, basis, territories, effective_from, effective_to, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id, status`,
      [a.tenantId, d.subjectId, d.rightType, d.holderId, d.shareBp, d.basis, d.territories ?? WORLD, d.effectiveFrom ?? null, d.effectiveTo ?? null, d.notes ?? '', a.userId], { subjectId: d.subjectId, rightType: d.rightType, shareBp: d.shareBp }));
  }
  /** Verification is a review decision: needs rights:review, and the asserter cannot verify their own claim (owners excepted). */
  verifyClaim(a: AuthContext, id: string, client: ClientMeta) {
    return this.run(a, async (tx) => {
      const c = await this.must(tx, 'SELECT id, status, created_by FROM ownership_claims WHERE id = $1 FOR UPDATE', [id], 'Ownership claim') as { status: string; created_by: string | null };
      if (c.status !== 'asserted') throw Errors.conflict(`A ${c.status} claim cannot be verified`);
      if (c.created_by === a.userId && a.role?.key !== OWNER_ROLE_KEY) throw Errors.forbidden('You cannot verify a claim you asserted yourself');
      await tx.savepoint(() => tx.exec("UPDATE ownership_claims SET status = 'verified', verified_by = $2, verified_at = now() WHERE id = $1", [id, a.userId]));
      await this.rec(a, tx, 'ownership_claim.verified', 'ownership_claim', id, client);
      return { id, status: 'verified' };
    });
  }
  setClaimStatus(a: AuthContext, id: string, status: 'withdrawn' | 'rejected' | 'disputed', client: ClientMeta) {
    return this.run(a, async (tx) => {
      const n = await tx.exec("UPDATE ownership_claims SET status = $2 WHERE id = $1 AND status NOT IN ('withdrawn', 'rejected')", [id, status]);
      if (n === 0) throw Errors.notFound('Ownership claim');
      await this.rec(a, tx, `ownership_claim.${status}`, 'ownership_claim', id, client);
      return { id, status };
    });
  }

  // ------------------------------------------------------------ agreements ---
  listAgreements(a: AuthContext, holderId?: string) {
    return this.run(a, (tx) => tx.many(
      `SELECT g.id, g.agreement_type AS "agreementType", g.title, g.counterparty_holder_id AS "counterpartyHolderId", h.legal_name AS "counterpartyName", ${D('g.effective_from')} AS "effectiveFrom",
              ${D('g.effective_to')} AS "effectiveTo", g.territories, g.permitted_uses AS "permittedUses", g.restrictions, g.terms_summary AS "termsSummary", g.status, g.supersedes_id AS "supersedesId", g.created_at AS "createdAt"
         FROM license_agreements g JOIN rights_holders h ON h.id = g.counterparty_holder_id WHERE ($1::uuid IS NULL OR g.counterparty_holder_id = $1) ORDER BY g.created_at DESC LIMIT 500`, [holderId ?? null]));
  }
  createAgreement(a: AuthContext, d: { agreementType: string; title: string; counterpartyHolderId: string; effectiveFrom: string; effectiveTo?: string; territories?: string[]; permittedUses?: string[]; restrictions?: Record<string, unknown>; termsSummary?: string; supersedesId?: string }, client: ClientMeta) {
    return this.run(a, async (tx) => {
      const row = await this.insert<{ id: string }>(a, tx, 'license_agreement.created', 'license_agreement', client,
        `INSERT INTO license_agreements (tenant_id, agreement_type, title, counterparty_holder_id, effective_from, effective_to, territories, permitted_uses, restrictions, terms_summary, supersedes_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, status`,
        [a.tenantId, d.agreementType, d.title, d.counterpartyHolderId, d.effectiveFrom, d.effectiveTo ?? null, d.territories ?? WORLD, d.permittedUses ?? [], JSON.stringify(d.restrictions ?? {}), d.termsSummary ?? '', d.supersedesId ?? null, a.userId]);
      if (d.supersedesId) await tx.exec("UPDATE license_agreements SET status = 'superseded' WHERE id = $1 AND status = 'active'", [d.supersedesId]);
      return row;
    });
  }
  setAgreementStatus(a: AuthContext, id: string, status: 'terminated', client: ClientMeta) {
    return this.run(a, async (tx) => {
      const n = await tx.exec("UPDATE license_agreements SET status = $2 WHERE id = $1 AND status = 'active'", [id, status]);
      if (n === 0) throw Errors.notFound('Active agreement');
      await this.rec(a, tx, 'license_agreement.terminated', 'license_agreement', id, client);
      return { id, status };
    });
  }

  // ---------------------------------------------------------------- grants ---
  listGrants(a: AuthContext, subjectId?: string) {
    return this.run(a, (tx) => tx.many(
      `SELECT id, subject_id AS "subjectId", right_type AS "rightType", licensor_holder_id AS "licensorHolderId", licensee_holder_id AS "licenseeHolderId", agreement_id AS "agreementId", usage_scope AS "usageScope",
              territories, ${D('valid_from')} AS "validFrom", ${D('valid_to')} AS "validTo", exclusive, status FROM rights_grants WHERE ($1::uuid IS NULL OR subject_id = $1) ORDER BY created_at DESC LIMIT 500`, [subjectId ?? null]));
  }
  createGrant(a: AuthContext, d: { subjectId: string; rightType: string; licensorHolderId: string; licenseeHolderId?: string; agreementId?: string; usageScope: string[]; territories?: string[]; validFrom: string; validTo?: string; exclusive?: boolean }, client: ClientMeta) {
    return this.run(a, (tx) => this.insert(a, tx, 'rights_grant.created', 'rights_subject', client,
      `INSERT INTO rights_grants (tenant_id, subject_id, right_type, licensor_holder_id, licensee_holder_id, agreement_id, usage_scope, territories, valid_from, valid_to, exclusive, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, status`,
      [a.tenantId, d.subjectId, d.rightType, d.licensorHolderId, d.licenseeHolderId ?? null, d.agreementId ?? null, d.usageScope, d.territories ?? WORLD, d.validFrom, d.validTo ?? null, d.exclusive ?? false, a.userId], { subjectId: d.subjectId }));
  }
  revokeGrant(a: AuthContext, id: string, client: ClientMeta) {
    return this.run(a, async (tx) => {
      const n = await tx.exec("UPDATE rights_grants SET status = 'revoked' WHERE id = $1 AND status = 'active'", [id]);
      if (n === 0) throw Errors.notFound('Active grant');
      await this.rec(a, tx, 'rights_grant.revoked', 'rights_grant', id, client);
      return { id, status: 'revoked' };
    });
  }

  // -------------------------------------------------------------- consents ---
  listConsents(a: AuthContext, holderId?: string) {
    return this.run(a, (tx) => tx.many(
      `SELECT c.id, c.holder_id AS "holderId", h.legal_name AS "holderName", c.subject_id AS "subjectId", c.consent_kind AS "consentKind", c.permitted_uses AS "permittedUses", c.territories,
              c.ai_training_permitted AS "aiTrainingPermitted", c.ai_synthesis_permitted AS "aiSynthesisPermitted", ${D('c.valid_from')} AS "validFrom", ${D('c.valid_to')} AS "validTo", c.status,
              c.revoked_at AS "revokedAt", c.evidence_record_id AS "evidenceRecordId"
         FROM consent_records c JOIN rights_holders h ON h.id = c.holder_id WHERE ($1::uuid IS NULL OR c.holder_id = $1) ORDER BY c.created_at DESC LIMIT 500`, [holderId ?? null]));
  }
  createConsent(a: AuthContext, d: { holderId: string; subjectId?: string; consentKind: string; permittedUses?: string[]; territories?: string[]; aiTrainingPermitted?: boolean; aiSynthesisPermitted?: boolean; validFrom: string; validTo?: string; evidenceRecordId: string }, client: ClientMeta) {
    return this.run(a, (tx) => this.insert(a, tx, 'consent.recorded', 'rights_holder', client,
      `INSERT INTO consent_records (tenant_id, holder_id, subject_id, consent_kind, permitted_uses, territories, ai_training_permitted, ai_synthesis_permitted, valid_from, valid_to, evidence_record_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, status`,
      [a.tenantId, d.holderId, d.subjectId ?? null, d.consentKind, d.permittedUses ?? [], d.territories ?? WORLD, d.aiTrainingPermitted ?? false, d.aiSynthesisPermitted ?? false, d.validFrom, d.validTo ?? null, d.evidenceRecordId, a.userId], { holderId: d.holderId, kind: d.consentKind }));
  }
  revokeConsent(a: AuthContext, id: string, client: ClientMeta) {
    return this.run(a, async (tx) => {
      const n = await tx.exec("UPDATE consent_records SET status = 'revoked', revoked_at = now() WHERE id = $1 AND status = 'active'", [id]);
      if (n === 0) throw Errors.notFound('Active consent');
      await this.rec(a, tx, 'consent.revoked', 'consent_record', id, client);
      return { id, status: 'revoked' };
    });
  }

  // -------------------------------------------------------------- disputes ---
  listDisputes(a: AuthContext, status?: string) {
    return this.run(a, (tx) => tx.many(
      `SELECT d.id, d.subject_id AS "subjectId", d.right_type AS "rightType", d.claim_id AS "claimId", d.reason, d.status, d.resolution, d.opened_at AS "openedAt", d.resolved_at AS "resolvedAt",
              COALESCE(w.title, rec.title, av.title, ma.name, ar.name) AS "subjectTitle"
         FROM rights_disputes d JOIN rights_subjects s ON s.id = d.subject_id LEFT JOIN musical_works w ON w.id = s.work_id LEFT JOIN recordings rec ON rec.id = s.recording_id
         LEFT JOIN audiovisual_works av ON av.id = s.audiovisual_work_id LEFT JOIN media_assets ma ON ma.id = s.media_asset_id LEFT JOIN artists ar ON ar.id = s.artist_id
        WHERE ($1::text IS NULL OR d.status = $1) ORDER BY d.opened_at DESC LIMIT 500`, [status ?? null]));
  }
  openDispute(a: AuthContext, d: { subjectId: string; rightType?: string; claimId?: string; raisedByHolderId?: string; reason: string }, client: ClientMeta) {
    return this.run(a, async (tx) => {
      const row = await this.insert<{ id: string }>(a, tx, 'rights_dispute.opened', 'rights_subject', client,
        'INSERT INTO rights_disputes (tenant_id, subject_id, right_type, claim_id, raised_by_holder_id, reason, opened_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, status',
        [a.tenantId, d.subjectId, d.rightType ?? null, d.claimId ?? null, d.raisedByHolderId ?? null, d.reason, a.userId], { subjectId: d.subjectId });
      if (d.claimId) await tx.exec("UPDATE ownership_claims SET status = 'disputed' WHERE id = $1 AND status IN ('asserted', 'verified')", [d.claimId]);
      return row;
    });
  }
  resolveDispute(a: AuthContext, id: string, d: { status: string; resolution: string }, client: ClientMeta) {
    return this.run(a, async (tx) => {
      const n = await tx.exec("UPDATE rights_disputes SET status = $2, resolution = $3, resolved_by = $4, resolved_at = now() WHERE id = $1 AND status IN ('open', 'under_review')", [id, d.status, d.resolution, a.userId]);
      if (n === 0) throw Errors.notFound('Open dispute');
      await this.rec(a, tx, `rights_dispute.${d.status}`, 'rights_dispute', id, client);
      return { id, status: d.status };
    });
  }

  // -------------------------------------------------------------- evidence ---
  listEvidence(a: AuthContext, subjectId?: string) {
    return this.run(a, (tx) => tx.many(
      `SELECT e.id, e.seq::int, e.evidence_kind AS "evidenceKind", e.subject_id AS "subjectId", e.holder_id AS "holderId", e.title, ${D('e.document_date')} AS "documentDate", e.source,
              e.media_asset_version_id AS "mediaAssetVersionId", encode(e.content_sha256, 'hex') AS "contentSha256", e.supersedes_id AS "supersedesId", e.created_at AS "createdAt", encode(e.hash, 'hex') AS hash
         FROM evidence_records e WHERE ($1::uuid IS NULL OR e.subject_id = $1) ORDER BY e.seq DESC LIMIT 500`, [subjectId ?? null]));
  }
  /** The evidence body is stored verbatim as DATA; it is never executed or treated as instructions. */
  createEvidence(a: AuthContext, d: { evidenceKind: string; subjectId?: string; holderId?: string; title: string; body?: string; mediaAssetVersionId?: string; documentDate?: string; supersedesId?: string }, client: ClientMeta) {
    return this.run(a, async (tx) => {
      let digest: Buffer;
      if (d.mediaAssetVersionId) {
        const v = await tx.maybeOne<{ sha256: Buffer; status: string }>('SELECT sha256, status FROM media_asset_versions WHERE id = $1', [d.mediaAssetVersionId]);
        if (!v) throw Errors.notFound('Document');
        if (v.status !== 'verified') throw Errors.conflict('Evidence documents must be verified uploads');
        digest = v.sha256;
      } else if (d.body?.trim()) {
        digest = createHash('sha256').update(d.body.trim(), 'utf8').digest();
      } else throw Errors.badRequest('Provide a verified document or the text of the evidence');
      return this.insert(a, tx, 'evidence.recorded', 'evidence_record', client,
        `INSERT INTO evidence_records (tenant_id, evidence_kind, subject_id, holder_id, title, body, media_asset_version_id, content_sha256, document_date, source, supersedes_id, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, seq::int AS seq`,
        [a.tenantId, d.evidenceKind, d.subjectId ?? null, d.holderId ?? null, d.title, d.body ?? null, d.mediaAssetVersionId ?? null, digest, d.documentDate ?? null, d.mediaAssetVersionId ? 'uploaded' : 'entered', d.supersedesId ?? null, a.userId], { kind: d.evidenceKind });
    });
  }
  verifyEvidenceChain(a: AuthContext) {
    return this.run(a, async (tx) => {
      const r = await tx.one<{ rows_checked: string; valid: boolean; first_invalid_seq: string | null }>('SELECT * FROM verify_rights_evidence()');
      return { rowsChecked: Number(r.rows_checked), valid: r.valid, firstInvalidSeq: r.first_invalid_seq ? Number(r.first_invalid_seq) : null };
    });
  }

  // --------------------------------------------------------- contributions ---
  createContribution(a: AuthContext, d: { subjectId: string; holderId: string; contributionRole: string; creationMode?: string; description?: string }, client: ClientMeta) {
    return this.run(a, (tx) => this.insert(a, tx, 'contribution.recorded', 'rights_subject', client,
      'INSERT INTO creative_contributions (tenant_id, subject_id, holder_id, contribution_role, creation_mode, description, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [a.tenantId, d.subjectId, d.holderId, d.contributionRole, d.creationMode ?? 'human', d.description ?? '', a.userId], { subjectId: d.subjectId }));
  }
  withdrawContribution(a: AuthContext, id: string, client: ClientMeta) {
    return this.run(a, async (tx) => {
      const n = await tx.exec("UPDATE creative_contributions SET status = 'withdrawn' WHERE id = $1 AND status = 'active'", [id]);
      if (n === 0) throw Errors.notFound('Active contribution');
      await this.rec(a, tx, 'contribution.withdrawn', 'creative_contribution', id, client);
      return { id, status: 'withdrawn' };
    });
  }

  // ---------------------------------------------------------------- splits ---
  createSplit(a: AuthContext, d: { subjectId: string; splitKind: string; effectiveFrom: string; effectiveTo?: string; allocations: { holderId: string; group?: string; shareBp: number }[] }, client: ClientMeta) {
    return this.run(a, async (tx) => {
      const set = await this.insert<{ id: string; version: number }>(a, tx, 'royalty_split.drafted', 'rights_subject', client,
        'INSERT INTO royalty_split_sets (tenant_id, subject_id, split_kind, effective_from, effective_to, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, version',
        [a.tenantId, d.subjectId, d.splitKind, d.effectiveFrom, d.effectiveTo ?? null, a.userId], { subjectId: d.subjectId });
      for (const x of d.allocations) {
        await tx.savepoint(() => tx.exec('INSERT INTO royalty_split_allocations (tenant_id, split_set_id, holder_id, allocation_group, share_bp) VALUES ($1, $2, $3, $4, $5)', [a.tenantId, set.id, x.holderId, x.group ?? 'default', x.shareBp]));
      }
      return { ...set, status: 'draft' };
    });
  }
  /** Activation validates every group totals exactly 10000 bp and that no active period overlaps (database-enforced). */
  activateSplit(a: AuthContext, id: string, client: ClientMeta) {
    return this.run(a, async (tx) => {
      await this.must(tx, 'SELECT id FROM royalty_split_sets WHERE id = $1 FOR UPDATE', [id], 'Royalty split');
      await tx.savepoint(() => tx.exec("UPDATE royalty_split_sets SET status = 'active' WHERE id = $1", [id]));
      await this.rec(a, tx, 'royalty_split.activated', 'royalty_split_set', id, client);
      return { id, status: 'active' };
    });
  }

  // ---------------------------------------------- model licences & provenance ---
  listModelLicenses(a: AuthContext) {
    return this.run(a, (tx) => tx.many(
      `SELECT id, provider, model_name AS "modelName", model_version AS "modelVersion", license_name AS "licenseName", terms_url AS "termsUrl", commercial_use AS "commercialUse", output_ownership AS "outputOwnership",
              attribution_required AS "attributionRequired", restrictions, ${D('valid_from')} AS "validFrom", ${D('valid_to')} AS "validTo", evidence_record_id AS "evidenceRecordId"
         FROM model_license_versions ORDER BY provider, model_name, valid_from DESC LIMIT 500`));
  }
  createModelLicense(a: AuthContext, d: { provider: string; modelName: string; modelVersion: string; licenseName: string; termsUrl?: string; commercialUse: string; outputOwnership: string; attributionRequired?: boolean; restrictions?: Record<string, unknown>; validFrom: string; validTo?: string; evidenceRecordId?: string }, client: ClientMeta) {
    return this.run(a, (tx) => this.insert(a, tx, 'model_license.recorded', 'model_license', client,
      `INSERT INTO model_license_versions (tenant_id, provider, model_name, model_version, license_name, terms_url, commercial_use, output_ownership, attribution_required, restrictions, valid_from, valid_to, evidence_record_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
      [a.tenantId, d.provider, d.modelName, d.modelVersion, d.licenseName, d.termsUrl ?? null, d.commercialUse, d.outputOwnership, d.attributionRequired ?? false, JSON.stringify(d.restrictions ?? {}), d.validFrom, d.validTo ?? null, d.evidenceRecordId ?? null, a.userId]));
  }
  createProvenance(a: AuthContext, d: { subjectId: string; mediaAssetVersionId?: string; provider: string; modelName: string; modelVersion: string; modelLicenseVersionId?: string; sourceInputs?: Record<string, unknown>; parameters?: Record<string, unknown>; humanInvolvement?: string; generatedAt: string; agentRunId?: string }, client: ClientMeta) {
    return this.run(a, (tx) => this.insert(a, tx, 'provenance.recorded', 'rights_subject', client,
      `INSERT INTO generation_provenance (tenant_id, subject_id, media_asset_version_id, provider, model_name, model_version, model_license_version_id, source_inputs, parameters, human_involvement, generated_at, agent_run_id, fingerprint, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, '\\x00', $13) RETURNING id, encode(fingerprint, 'hex') AS fingerprint`,
      [a.tenantId, d.subjectId, d.mediaAssetVersionId ?? null, d.provider, d.modelName, d.modelVersion, d.modelLicenseVersionId ?? null, JSON.stringify(d.sourceInputs ?? {}), JSON.stringify(d.parameters ?? {}), d.humanInvolvement ?? '', d.generatedAt, d.agentRunId ?? null, a.userId], { subjectId: d.subjectId }));
  }

  // --------------------------------------------------------------- samples ---
  declareSample(a: AuthContext, d: { subjectId: string; declarationKind: string; sourceTitle: string; sourceArtist?: string; description?: string; licenseAgreementId?: string }, client: ClientMeta) {
    return this.run(a, (tx) => this.insert(a, tx, 'sample.declared', 'rights_subject', client,
      `INSERT INTO sample_declarations (tenant_id, subject_id, declaration_kind, source_title, source_artist, description, license_agreement_id, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, CASE WHEN $7::uuid IS NULL THEN 'declared' ELSE 'licensed' END, $8) RETURNING id, status`,
      [a.tenantId, d.subjectId, d.declarationKind, d.sourceTitle, d.sourceArtist ?? null, d.description ?? '', d.licenseAgreementId ?? null, a.userId], { subjectId: d.subjectId }));
  }
  updateSample(a: AuthContext, id: string, d: { status: string; licenseAgreementId?: string }, client: ClientMeta) {
    return this.run(a, async (tx) => {
      const n = await tx.savepoint(() => tx.exec('UPDATE sample_declarations SET status = $2, license_agreement_id = COALESCE($3, license_agreement_id) WHERE id = $1', [id, d.status, d.licenseAgreementId ?? null]));
      if (n === 0) throw Errors.notFound('Sample declaration');
      await this.rec(a, tx, 'sample.updated', 'sample_declaration', id, client, { status: d.status });
      return { id, status: d.status };
    });
  }
}
