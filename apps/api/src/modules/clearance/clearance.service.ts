import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, PgError, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { ClearanceDecision, ClearanceInput, evaluateClearance, IntendedUse, POLICY_VERSION, RightType } from './policy';

export interface ClearanceView {
  id: string;
  subjectId: string;
  outcome: string;
  policyVersion: string;
  status: 'current' | 'stale' | 'superseded';
  subjectRevision: string;
  intendedUse: IntendedUse;
  findings: ClearanceDecision['findings'];
  explanation: string;
  evidenceFingerprint: string;
  createdAt: Date;
  latestReview: { decision: string; comment: string | null; reviewedBy: string; reviewedByName: string | null; createdAt: Date } | null;
  /** True only if a human approved THIS current, non-blocked clearance. Never set by the engine. */
  humanApproved: boolean;
}

interface ClearanceRow {
  id: string; subject_id: string; outcome: string; policy_version: string; status: ClearanceView['status']; subject_revision: string;
  intended_use: IntendedUse; findings: ClearanceDecision['findings']; explanation: string; evidence_fingerprint: Buffer; created_at: Date;
  r_decision: string | null; r_comment: string | null; r_by: string | null; r_name: string | null; r_at: Date | null;
}

const SELECT = `
  SELECT c.id, c.subject_id, c.outcome, c.policy_version, c.status, c.subject_revision, c.intended_use, c.findings, c.explanation, c.evidence_fingerprint, c.created_at,
         r.decision AS r_decision, r.comment AS r_comment, r.reviewed_by AS r_by, u.display_name AS r_name, r.created_at AS r_at
    FROM rights_clearances c
    LEFT JOIN LATERAL (SELECT * FROM clearance_reviews x WHERE x.clearance_id = c.id ORDER BY x.created_at DESC, x.id DESC LIMIT 1) r ON true
    LEFT JOIN users u ON u.id = r.reviewed_by`;

const toView = (r: ClearanceRow): ClearanceView => ({
  id: r.id, subjectId: r.subject_id, outcome: r.outcome, policyVersion: r.policy_version, status: r.status, subjectRevision: r.subject_revision,
  intendedUse: r.intended_use, findings: r.findings, explanation: r.explanation, evidenceFingerprint: r.evidence_fingerprint.toString('hex'), createdAt: r.created_at,
  latestReview: r.r_decision ? { decision: r.r_decision, comment: r.r_comment, reviewedBy: r.r_by!, reviewedByName: r.r_name, createdAt: r.r_at! } : null,
  humanApproved: r.status === 'current' && r.outcome !== 'BLOCKED' && r.r_decision === 'approve',
});

/** Stable JSON (sorted keys) so the evidence fingerprint is reproducible. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

const D = (col: string) => `to_char(${col}, 'YYYY-MM-DD')`;

@Injectable()
export class ClearanceService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  private ctx(auth: AuthContext) {
    return { userId: auth.userId, tenantId: auth.tenantId };
  }

  /**
   * Evaluates (or re-evaluates) a subject. The decision is stored against the
   * exact rights revision it was computed from; the subject row is locked FOR
   * SHARE so rights data cannot change mid-evaluation (and the DB refuses to
   * store a decision for a different revision). Re-running with unchanged
   * evidence returns the existing clearance instead of creating a duplicate.
   */
  async evaluate(auth: AuthContext, subjectId: string, intended: IntendedUse, client: ClientMeta, today = new Date().toISOString().slice(0, 10)): Promise<ClearanceView> {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      const input = await this.gather(tx, subjectId, intended, today);
      const decision = evaluateClearance(input);
      // `today` is a clock input, not evidence: fingerprint everything else.
      const { today: _today, ...evidence } = input;
      const fingerprint = createHash('sha256').update(canonical({ policy: POLICY_VERSION, evidence })).digest();

      const existing = await tx.maybeOne<{ id: string; evidence_fingerprint: Buffer }>(
        "SELECT id, evidence_fingerprint FROM rights_clearances WHERE subject_id = $1 AND status = 'current'", [subjectId]);
      if (existing && existing.evidence_fingerprint.equals(fingerprint)) return this.getTx(tx, existing.id);

      if (existing) await tx.exec("UPDATE rights_clearances SET status = 'superseded' WHERE id = $1", [existing.id]);
      const id = (await tx.one<{ id: string }>(
        `INSERT INTO rights_clearances (tenant_id, subject_id, intended_use, outcome, policy_version, subject_revision, evidence_fingerprint, findings, explanation, computed_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [auth.tenantId, subjectId, JSON.stringify(intended), decision.outcome, decision.policyVersion, input.revision, fingerprint,
          JSON.stringify(decision.findings), decision.explanation, auth.userId])).id;
      await this.audit.record(tx, {
        action: 'clearance.evaluated', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'rights_subject', targetId: subjectId,
        metadata: { clearanceId: id, outcome: decision.outcome, policyVersion: decision.policyVersion, findings: decision.findings.map((f) => f.code) }, client,
      });
      return this.getTx(tx, id);
    });
  }

  /** Re-runs evaluation for subjects whose current clearance was invalidated by a rights change. */
  async reevaluateStale(auth: AuthContext, client: ClientMeta): Promise<{ reevaluated: number }> {
    const stale = await this.db.withContext(this.ctx(auth), (tx) => tx.many<{ subject_id: string; intended_use: IntendedUse }>(
      `SELECT DISTINCT ON (c.subject_id) c.subject_id, c.intended_use FROM rights_clearances c
        WHERE c.status = 'stale' AND NOT EXISTS (SELECT 1 FROM rights_clearances x WHERE x.subject_id = c.subject_id AND x.status = 'current')
        ORDER BY c.subject_id, c.created_at DESC LIMIT 100`));
    for (const s of stale) await this.evaluate(auth, s.subject_id, s.intended_use, client);
    return { reevaluated: stale.length };
  }

  get(auth: AuthContext, id: string): Promise<ClearanceView> {
    return this.db.withContext(this.ctx(auth), (tx) => this.getTx(tx, id));
  }

  /** The clearance that currently applies to a subject, or its latest invalidated one (flagged by status). */
  forSubject(auth: AuthContext, subjectId: string): Promise<{ current: ClearanceView | null; latest: ClearanceView | null }> {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      const rows = await tx.many<ClearanceRow>(`${SELECT} WHERE c.subject_id = $1 ORDER BY c.created_at DESC LIMIT 1`, [subjectId]);
      const latest = rows[0] ? toView(rows[0]) : null;
      return { current: latest?.status === 'current' ? latest : null, latest };
    });
  }

  /** Review queue: what a human must act on. Stale clearances need re-evaluation first; others need a decision. */
  queue(auth: AuthContext, limit: number) {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      const rows = await tx.many<ClearanceRow & { title: string; subject_kind: string }>(
        `${SELECT.replace('SELECT c.id,', `SELECT s.subject_kind, COALESCE(w.title, rec.title, av.title, ma.name, ar.name, '(unknown)') AS title, c.id,`)}
           JOIN rights_subjects s ON s.id = c.subject_id
           LEFT JOIN musical_works w ON w.id = s.work_id LEFT JOIN recordings rec ON rec.id = s.recording_id
           LEFT JOIN audiovisual_works av ON av.id = s.audiovisual_work_id LEFT JOIN media_assets ma ON ma.id = s.media_asset_id LEFT JOIN artists ar ON ar.id = s.artist_id
          WHERE c.id = (SELECT id FROM rights_clearances x WHERE x.subject_id = c.subject_id ORDER BY x.created_at DESC LIMIT 1)
            AND (c.status = 'stale' OR (c.status = 'current' AND c.outcome <> 'BLOCKED' AND COALESCE(r.decision, 'none') <> 'approve'))
          ORDER BY c.created_at ASC LIMIT $1`, [limit]);
      return rows.map((r) => ({ ...toView(r), subjectTitle: r.title, subjectKind: r.subject_kind }));
    });
  }

  /** A human decision. The database refuses reviews of non-current clearances and approvals of BLOCKED ones. */
  async review(auth: AuthContext, clearanceId: string, decision: 'approve' | 'reject' | 'request_evidence', comment: string | null, client: ClientMeta): Promise<ClearanceView> {
    if (decision !== 'approve' && !comment?.trim()) throw Errors.badRequest('A comment is required when rejecting or requesting more evidence');
    return this.db.withContext(this.ctx(auth), async (tx) => {
      await this.getTx(tx, clearanceId); // 404 across tenants
      try {
        await tx.savepoint(() => tx.exec(
          'INSERT INTO clearance_reviews (tenant_id, clearance_id, decision, comment, reviewed_by) VALUES ($1, $2, $3, $4, $5)',
          [auth.tenantId, clearanceId, decision, comment, auth.userId]));
      } catch (e) {
        const c = PgError.constraint(e);
        if (c === 'cannot_approve_blocked' || c === 'clearance_not_current') throw Errors.conflict((e as Error).message);
        throw e;
      }
      await this.audit.record(tx, {
        action: `clearance.review_${decision}`, tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'rights_clearance', targetId: clearanceId, metadata: { comment }, client,
      });
      return this.getTx(tx, clearanceId);
    });
  }

  // ------------------------------------------------------------- releases ---
  /**
   * draft -> in_review. A suspended or remediation release can also be resubmitted: that is the
   * first step of resuming, and it still needs a NEW clearance and a NEW human authorization.
   * (A remediation stays open until the release is re-authorized or withdrawn downstream.)
   */
  async submitReleaseForReview(auth: AuthContext, releaseId: string, client: ClientMeta): Promise<void> {
    await this.db.withContext(this.ctx(auth), async (tx) => {
      const n = await tx.exec("UPDATE releases SET status = 'in_review' WHERE id = $1 AND status IN ('draft', 'suspended', 'remediation')", [releaseId]);
      if (n === 0) throw Errors.conflict('Only a draft, suspended or remediation release can be submitted for review');
      await this.audit.record(tx, { action: 'release.submitted_for_review', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'release', targetId: releaseId, client });
    });
  }

  /** Every authorization this release has had, newest first, with the clearances each relied on. History is never removed. */
  authorizationHistory(auth: AuthContext, releaseId: string) {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      if (!(await tx.maybeOne('SELECT 1 FROM releases WHERE id = $1', [releaseId]))) throw Errors.notFound('Release');
      return tx.many(
        `SELECT a.id, a.status, a.authorized_at AS "authorizedAt", a.authorized_by AS "authorizedBy", u.display_name AS "authorizedByName",
                a.invalidated_at AS "invalidatedAt", a.invalidation_reason AS "invalidationReason", a.invalidated_clearance_id AS "invalidatedClearanceId",
                COALESCE((SELECT json_agg(json_build_object('subjectId', b.subject_id, 'clearanceId', b.clearance_id, 'subjectRevision', b.subject_revision) ORDER BY b.subject_id)
                            FROM release_authorization_basis b WHERE b.authorization_id = a.id), '[]') AS basis
           FROM release_authorizations a LEFT JOIN users u ON u.id = a.authorized_by WHERE a.release_id = $1 ORDER BY a.authorized_at DESC, a.id`, [releaseId]);
    });
  }

  /**
   * Dry run of the commercial gate: may this release be used for distribution or licensing right now?
   * Informational. The real enforcement is inside release_request_commercial_operation().
   */
  async commercialGate(auth: AuthContext, releaseId: string): Promise<{ allowed: boolean; reasons: string[] }> {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      try {
        const r = await tx.savepoint(() => tx.one<{ allowed: boolean; reasons: string[] }>('SELECT allowed, reasons FROM release_commercial_gate($1)', [releaseId]));
        return { allowed: r.allowed, reasons: r.reasons };
      } catch (e) {
        if ((e as { code?: string }).code === 'P0002') throw Errors.notFound('Release');
        throw e;
      }
    });
  }

  listRemediations(auth: AuthContext, releaseId: string) {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      if (!(await tx.maybeOne('SELECT 1 FROM releases WHERE id = $1', [releaseId]))) throw Errors.notFound('Release');
      return tx.many(
        `SELECT x.id, x.status, x.reason, x.opened_at AS "openedAt", x.resolved_at AS "resolvedAt", x.resolution, x.resolution_note AS "resolutionNote",
                x.resolved_by AS "resolvedBy", x.authorization_id AS "authorizationId"
           FROM release_remediations x WHERE x.release_id = $1 ORDER BY x.opened_at DESC`, [releaseId]);
    });
  }

  /** A person attests that the release was withdrawn downstream. It becomes 'suspended' and needs new clearance + authorization to resume. */
  async resolveRemediation(auth: AuthContext, remediationId: string, note: string, client: ClientMeta): Promise<{ status: 'suspended' }> {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      try {
        await tx.savepoint(() => tx.exec('SELECT release_resolve_remediation($1, $2)', [remediationId, note]));
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === '42501') throw Errors.forbidden((e as Error).message);
        if (code === 'P0002') throw Errors.notFound('Remediation');
        if (PgError.isCheckViolation(e)) throw Errors.conflict((e as Error).message);
        throw e;
      }
      await this.audit.record(tx, { action: 'release.remediation_resolved', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'release_remediation', targetId: remediationId, client });
      return { status: 'suspended' as const };
    });
  }

  /**
   * The ONLY way to authorise a release. The permission check and the clearance
   * checks are re-performed inside the database (release_authorize), so neither a
   * missing guard in application code nor an agent can skip them. Nothing is
   * distributed by this action.
   */
  async authorizeRelease(auth: AuthContext, releaseId: string, client: ClientMeta): Promise<{ status: 'authorized' }> {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      try {
        await tx.savepoint(() => tx.exec('SELECT release_authorize($1)', [releaseId]));
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === '42501') throw Errors.forbidden((e as Error).message);
        if (code === 'P0002') throw Errors.notFound('Release');
        if (PgError.isCheckViolation(e)) throw Errors.conflict((e as Error).message);
        throw e;
      }
      await this.audit.record(tx, { action: 'release.authorized', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'release', targetId: releaseId, client });
      return { status: 'authorized' as const };
    });
  }

  // -------------------------------------------------------------- helpers ---
  private async getTx(tx: Tx, id: string): Promise<ClearanceView> {
    const row = await tx.maybeOne<ClearanceRow>(`${SELECT} WHERE c.id = $1`, [id]);
    if (!row) throw Errors.notFound('Clearance');
    return toView(row);
  }

  private async gather(tx: Tx, subjectId: string, intended: IntendedUse, today: string): Promise<ClearanceInput> {
    // Lock FIRST, read after: no rights change can commit until this transaction ends,
    // so every query below sees data consistent with `revision`. NULL = not in this tenant.
    const locked = await tx.one<{ rev: string | null }>('SELECT rights_lock_subject($1) AS rev', [subjectId]);
    if (locked.rev === null) throw Errors.notFound('Rights subject');
    const s = await tx.one<{ id: string; subject_kind: ClearanceInput['subject']['kind']; work_id: string | null; recording_id: string | null; audiovisual_work_id: string | null; media_asset_id: string | null; artist_id: string | null; rights_revision: string }>(
      'SELECT id, subject_kind, work_id, recording_id, audiovisual_work_id, media_asset_id, artist_id, $2::bigint AS rights_revision FROM rights_subjects WHERE id = $1', [subjectId, locked.rev]);

    const rec = s.recording_id ? await tx.maybeOne<{ title: string; work_id: string | null; artist_id: string | null }>('SELECT title, work_id, artist_id FROM recordings WHERE id = $1', [s.recording_id]) : null;
    const title = s.work_id ? (await tx.one<{ title: string }>('SELECT title FROM musical_works WHERE id = $1', [s.work_id])).title
      : rec ? rec.title
      : s.audiovisual_work_id ? (await tx.one<{ title: string }>('SELECT title FROM audiovisual_works WHERE id = $1', [s.audiovisual_work_id])).title
      : s.media_asset_id ? (await tx.one<{ title: string }>('SELECT name AS title FROM media_assets WHERE id = $1', [s.media_asset_id])).title
      : (await tx.one<{ title: string }>('SELECT name AS title FROM artists WHERE id = $1', [s.artist_id])).title;
    const workId = s.work_id ?? rec?.work_id ?? null;
    const hasLyrics = workId ? !!(await tx.maybeOne("SELECT 1 FROM composition_versions WHERE work_id = $1 AND lyrics IS NOT NULL AND btrim(lyrics) <> '' LIMIT 1", [workId])) : false;
    const artistId = s.artist_id ?? rec?.artist_id ?? null;

    const claims = await tx.many<{ id: string; right_type: RightType; holder_id: string; share_bp: number; status: string; territories: string[]; f: string | null; t: string | null }>(
      `SELECT id, right_type, holder_id, share_bp, status, territories, ${D('effective_from')} AS f, ${D('effective_to')} AS t FROM ownership_claims WHERE subject_id = $1`, [s.id]);
    const grants = await tx.many<{ id: string; right_type: RightType; licensor_holder_id: string; licensee_holder_id: string | null; usage_scope: string[]; territories: string[]; vf: string; vt: string | null; exclusive: boolean; status: string }>(
      `SELECT id, right_type, licensor_holder_id, licensee_holder_id, usage_scope, territories, ${D('valid_from')} AS vf, ${D('valid_to')} AS vt, exclusive, status FROM rights_grants WHERE subject_id = $1`, [s.id]);
    const contributions = await tx.many<{ id: string; holder_id: string; contribution_role: string; creation_mode: string; status: string }>(
      'SELECT id, holder_id, contribution_role, creation_mode, status FROM creative_contributions WHERE subject_id = $1', [s.id]);

    const holderIds = [...new Set([...claims.map((c) => c.holder_id), ...grants.flatMap((g) => [g.licensor_holder_id, g.licensee_holder_id].filter(Boolean) as string[]), ...contributions.map((c) => c.holder_id)])];
    const holders = await tx.many<{ id: string; legal_name: string; is_self: boolean }>(
      'SELECT id, legal_name, is_self FROM rights_holders WHERE id = ANY($1::uuid[]) OR is_self', [holderIds]);
    const agreements = await tx.many<{ id: string; counterparty_holder_id: string; agreement_type: string; f: string; t: string | null; status: string; territories: string[]; restrictions: Record<string, unknown> }>(
      `SELECT id, counterparty_holder_id, agreement_type, ${D('effective_from')} AS f, ${D('effective_to')} AS t, status, territories, restrictions
         FROM license_agreements WHERE counterparty_holder_id = ANY($1::uuid[]) OR id IN (SELECT license_agreement_id FROM sample_declarations WHERE subject_id = $2 AND license_agreement_id IS NOT NULL)`, [holderIds, s.id]);
    const personaRefs = artistId ? await tx.many<{ reference_kind: 'visual' | 'vocal' | 'likeness'; consent_record_id: string | null }>(
      `SELECT r.reference_kind, r.consent_record_id FROM artist_persona_references r JOIN artist_personas p ON p.id = r.persona_id
        WHERE p.artist_id = $1 AND p.version = (SELECT max(version) FROM artist_personas WHERE artist_id = $1)`, [artistId]) : [];
    const consents = await tx.many<{ id: string; holder_id: string; consent_kind: 'voice' | 'likeness' | 'name'; status: string; vf: string; vt: string | null; territories: string[]; ai: boolean }>(
      `SELECT id, holder_id, consent_kind, status, ${D('valid_from')} AS vf, ${D('valid_to')} AS vt, territories, ai_synthesis_permitted AS ai
         FROM consent_records WHERE holder_id = ANY($1::uuid[]) OR subject_id = $2`, [holderIds, s.id]);
    const disputes = await tx.many<{ id: string; status: string; right_type: string | null; reason: string }>('SELECT id, status, right_type, reason FROM rights_disputes WHERE subject_id = $1', [s.id]);
    const samples = await tx.many<{ id: string; source_title: string; status: string; license_agreement_id: string | null }>('SELECT id, source_title, status, license_agreement_id FROM sample_declarations WHERE subject_id = $1', [s.id]);
    const provenance = await tx.many<{ id: string; provider: string; model_name: string; model_version: string; generated_at: string; lid: string | null; commercial_use: string | null; output_ownership: string | null; vf: string | null; vt: string | null; simulated: boolean }>(
      `SELECT p.id, p.provider, p.model_name, p.model_version, to_char(p.generated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS generated_at,
              (COALESCE(p.parameters ->> 'simulated', p.source_inputs ->> 'simulated', 'false') = 'true') AS simulated,
              l.id AS lid, l.commercial_use, l.output_ownership, ${D('l.valid_from')} AS vf, ${D('l.valid_to')} AS vt
         FROM generation_provenance p LEFT JOIN model_license_versions l ON l.id = p.model_license_version_id WHERE p.subject_id = $1`, [s.id]);
    const evidence = await tx.many<{ id: string }>('SELECT id FROM evidence_records WHERE subject_id = $1', [s.id]);
    const orig = await tx.maybeOne<{ id: string; stale: boolean; summary: { status?: string } | null }>(
      `SELECT a.id, a.subject_revision < s.rights_revision AS stale, a.summary FROM originality_assessments a JOIN rights_subjects s ON s.id = a.subject_id
        WHERE a.subject_id = $1 AND a.status = 'completed' ORDER BY a.created_at DESC LIMIT 1`, [s.id]);
    const splits = await tx.many<{ id: string; split_kind: string; f: string; t: string | null; status: string }>(
      `SELECT id, split_kind, ${D('effective_from')} AS f, ${D('effective_to')} AS t, status FROM royalty_split_sets WHERE subject_id = $1`, [s.id]);

    return {
      subject: { id: s.id, kind: s.subject_kind, title, hasLyrics, workLinked: workId !== null },
      revision: Number(s.rights_revision), intended, today,
      holders: holders.map((h) => ({ id: h.id, name: h.legal_name, isSelf: h.is_self })),
      claims: claims.map((c) => ({ id: c.id, rightType: c.right_type, holderId: c.holder_id, shareBp: c.share_bp, status: c.status, territories: c.territories, from: c.f, to: c.t })),
      grants: grants.map((g) => ({ id: g.id, rightType: g.right_type, licensorId: g.licensor_holder_id, licenseeId: g.licensee_holder_id, usageScope: g.usage_scope, territories: g.territories, validFrom: g.vf, validTo: g.vt, exclusive: g.exclusive, status: g.status })),
      agreements: agreements.map((a) => ({ id: a.id, holderId: a.counterparty_holder_id, type: a.agreement_type, from: a.f, to: a.t, status: a.status, territories: a.territories, restrictions: a.restrictions })),
      consents: consents.map((c) => ({ id: c.id, holderId: c.holder_id, kind: c.consent_kind, status: c.status, validFrom: c.vf, validTo: c.vt, territories: c.territories, aiSynthesis: c.ai })),
      contributions: contributions.map((c) => ({ id: c.id, holderId: c.holder_id, role: c.contribution_role, mode: c.creation_mode, status: c.status })),
      disputes: disputes.map((d) => ({ id: d.id, status: d.status, rightType: d.right_type, reason: d.reason })),
      samples: samples.map((x) => ({ id: x.id, title: x.source_title, status: x.status, agreementId: x.license_agreement_id })),
      provenance: provenance.map((p) => ({
        id: p.id, provider: p.provider, model: p.model_name, modelVersion: p.model_version, generatedAt: p.generated_at, simulated: p.simulated,
        license: p.lid ? { id: p.lid, commercialUse: p.commercial_use!, outputOwnership: p.output_ownership!, validFrom: p.vf!, validTo: p.vt } : null,
      })),
      evidenceIds: evidence.map((e) => e.id),
      originality: orig ? { id: orig.id, stale: orig.stale, findingsRequireReview: orig.summary?.status === 'findings_require_review' } : null,
      splits: splits.map((x) => ({ id: x.id, kind: x.split_kind, from: x.f, to: x.t, status: x.status })),
      personaRefs: personaRefs.map((r) => ({ kind: r.reference_kind, consentId: r.consent_record_id })),
    };
  }
}
