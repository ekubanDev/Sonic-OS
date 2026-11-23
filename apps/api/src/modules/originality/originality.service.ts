import { Inject, Injectable, Optional } from '@nestjs/common';
import { Errors } from '../../common/errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { AnalysisData, AudioFingerprintProvider, runAnalysers, summarise } from './analysers';

export const AUDIO_FINGERPRINT_PROVIDER = Symbol('AUDIO_FINGERPRINT_PROVIDER');

export interface AssessmentView {
  id: string;
  subjectId: string;
  status: string;
  subjectRevision: string;
  stale: boolean;
  summary: ReturnType<typeof summarise> | null;
  createdAt: Date;
  completedAt: Date | null;
  results: {
    id: string; method: string; methodVersion: string; referenceCorpusId: string | null; referenceCorpusLabel: string;
    score: string | null; finding: string; summary: string; details: Record<string, unknown>; evaluatedAt: Date;
  }[];
}

interface SubjectRow {
  id: string; subject_kind: AnalysisData['subject']['kind']; work_id: string | null; recording_id: string | null;
  audiovisual_work_id: string | null; media_asset_id: string | null; artist_id: string | null; rights_revision: string;
}

/**
 * Runs the originality checks for a rights subject and stores every result as
 * evidence (method, version, corpus, score, date). The service never decides
 * "cleared": it reports findings. The clearance policy engine and human
 * reviewers make decisions (Module 03, stage 5+).
 */
@Injectable()
export class OriginalityService {
  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    @Optional() @Inject(AUDIO_FINGERPRINT_PROVIDER) private readonly audio?: AudioFingerprintProvider,
  ) {}

  async run(auth: AuthContext, subjectId: string, idempotencyKey: string | null, client: ClientMeta, today = new Date().toISOString().slice(0, 10)): Promise<AssessmentView> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      if (idempotencyKey) {
        const prior = await tx.maybeOne<{ id: string; subject_id: string }>('SELECT id, subject_id FROM originality_assessments WHERE idempotency_key = $1', [idempotencyKey]);
        if (prior) {
          if (prior.subject_id !== subjectId) throw Errors.conflict('This Idempotency-Key was already used for a different subject');
          return this.getTx(tx, prior.id);
        }
      }
      const subject = await tx.maybeOne<SubjectRow>(
        'SELECT id, subject_kind, work_id, recording_id, audiovisual_work_id, media_asset_id, artist_id, rights_revision FROM rights_subjects WHERE id = $1', [subjectId]);
      if (!subject) throw Errors.notFound('Rights subject');

      const data = await this.gather(tx, subject, today);
      const outputs = await runAnalysers(data, this.audio);
      const assessmentId = (await tx.one<{ id: string }>(
        `INSERT INTO originality_assessments (tenant_id, subject_id, subject_revision, idempotency_key, requested_by)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [auth.tenantId, subjectId, subject.rights_revision, idempotencyKey, auth.userId])).id;
      for (const o of outputs) {
        await tx.exec(
          `INSERT INTO originality_results (tenant_id, assessment_id, method, method_version, reference_corpus_id, reference_corpus_label, score, finding, summary, details)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [auth.tenantId, assessmentId, o.method, o.methodVersion, o.corpusId, o.corpusLabel.slice(0, 300), o.score, o.finding, o.summary.slice(0, 2000), JSON.stringify(o.details)]);
      }
      const summary = summarise(outputs);
      await tx.exec("UPDATE originality_assessments SET status = 'completed', summary = $2, completed_at = now() WHERE id = $1", [assessmentId, JSON.stringify(summary)]);
      await this.audit.record(tx, {
        action: 'originality.assessment_completed', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'rights_subject', targetId: subjectId,
        metadata: { assessmentId, status: summary.status, notRun: summary.notRun }, client,
      });
      return this.getTx(tx, assessmentId);
    });
  }

  get(auth: AuthContext, id: string): Promise<AssessmentView> {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, (tx) => this.getTx(tx, id));
  }

  list(auth: AuthContext, subjectId: string | undefined, limit: number) {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, (tx) => tx.many(
      `SELECT a.id, a.subject_id AS "subjectId", a.status, a.summary, a.created_at AS "createdAt",
              a.subject_revision < s.rights_revision AS stale
         FROM originality_assessments a JOIN rights_subjects s ON s.id = a.subject_id
        WHERE ($1::uuid IS NULL OR a.subject_id = $1) ORDER BY a.created_at DESC LIMIT $2`,
      [subjectId ?? null, limit]));
  }

  private async getTx(tx: Tx, id: string): Promise<AssessmentView> {
    const a = await tx.maybeOne<{ id: string; subject_id: string; status: string; subject_revision: string; summary: AssessmentView['summary']; created_at: Date; completed_at: Date | null; stale: boolean }>(
      `SELECT a.id, a.subject_id, a.status, a.subject_revision, a.summary, a.created_at, a.completed_at, a.subject_revision < s.rights_revision AS stale
         FROM originality_assessments a JOIN rights_subjects s ON s.id = a.subject_id WHERE a.id = $1`, [id]);
    if (!a) throw Errors.notFound('Originality assessment');
    const results = await tx.many<{ id: string; method: string; method_version: string; reference_corpus_id: string | null; reference_corpus_label: string; score: string | null; finding: string; summary: string; details: Record<string, unknown>; evaluated_at: Date }>(
      'SELECT id, method, method_version, reference_corpus_id, reference_corpus_label, score, finding, summary, details, evaluated_at FROM originality_results WHERE assessment_id = $1 ORDER BY evaluated_at, method', [id]);
    return {
      id: a.id, subjectId: a.subject_id, status: a.status, subjectRevision: a.subject_revision, stale: a.stale, summary: a.summary, createdAt: a.created_at, completedAt: a.completed_at,
      results: results.map((r) => ({ id: r.id, method: r.method, methodVersion: r.method_version, referenceCorpusId: r.reference_corpus_id, referenceCorpusLabel: r.reference_corpus_label, score: r.score, finding: r.finding, summary: r.summary, details: r.details, evaluatedAt: r.evaluated_at })),
    };
  }

  /** Snapshot of everything the analysers need, read under the caller's RLS context. */
  private async gather(tx: Tx, s: SubjectRow, today: string): Promise<AnalysisData> {
    const title = await this.subjectTitle(tx, s);
    const assetVersions = (await tx.many<{ id: string; asset_id: string; name: string; sha: string; size: string }>(
      `SELECT v.id, v.asset_id, a.name, encode(v.sha256, 'hex') AS sha, v.size_bytes AS size
         FROM media_asset_versions v JOIN media_assets a ON a.id = v.asset_id
        WHERE v.status = 'verified' AND (a.work_id = $1 OR a.recording_id = $2 OR a.audiovisual_work_id = $3 OR a.id = $4 OR a.artist_id = $5)`,
      [s.work_id, s.recording_id, s.audiovisual_work_id, s.media_asset_id, s.artist_id]))
      .map((r) => ({ id: r.id, assetId: r.asset_id, assetName: r.name, sha256: r.sha, sizeBytes: Number(r.size) }));
    const ownAssetIds = [...new Set(assetVersions.map((v) => v.assetId))];
    const duplicateHashes = assetVersions.length === 0 ? [] : (await tx.many<{ sha: string; asset_id: string; name: string; id: string }>(
      `SELECT encode(v.sha256, 'hex') AS sha, v.asset_id, a.name, v.id FROM media_asset_versions v JOIN media_assets a ON a.id = v.asset_id
        WHERE v.status = 'verified' AND v.sha256 = ANY($1::bytea[]) AND NOT (v.asset_id = ANY($2::uuid[]))`,
      [assetVersions.map((v) => Buffer.from(v.sha256, 'hex')), ownAssetIds]))
      .map((r) => ({ sha256: r.sha, assetId: r.asset_id, assetName: r.name, versionId: r.id }));

    const workId = s.work_id ?? (s.recording_id ? (await tx.maybeOne<{ work_id: string | null }>('SELECT work_id FROM recordings WHERE id = $1', [s.recording_id]))?.work_id ?? null : null);
    const lyrics = workId ? (await tx.maybeOne<{ lyrics: string | null }>('SELECT lyrics FROM composition_versions WHERE work_id = $1 ORDER BY version DESC LIMIT 1', [workId]))?.lyrics ?? null : null;

    const lyricCorpora: AnalysisData['lyricCorpora'] = [];
    if (lyrics) {
      const catalogue = await tx.many<{ work_id: string; title: string; lyrics: string }>(
        `SELECT DISTINCT ON (c.work_id) c.work_id, w.title, c.lyrics FROM composition_versions c JOIN musical_works w ON w.id = c.work_id
          WHERE c.lyrics IS NOT NULL AND ($1::uuid IS NULL OR c.work_id <> $1) ORDER BY c.work_id, c.version DESC LIMIT 500`, [workId]);
      lyricCorpora.push({ corpusId: null, label: "This workspace's catalogue", entries: catalogue.map((r) => ({ key: r.work_id, title: r.title, text: r.lyrics })) });
      for (const c of await tx.many<{ id: string; name: string }>("SELECT id, name FROM reference_corpora WHERE corpus_type = 'lyrics' AND status = 'active'")) {
        const entries = await tx.many<{ entry_key: string; title: string; text_body: string }>(
          'SELECT entry_key, title, text_body FROM reference_corpus_entries WHERE corpus_id = $1 AND text_body IS NOT NULL LIMIT 5000', [c.id]);
        lyricCorpora.push({ corpusId: c.id, label: c.name, entries: entries.map((e) => ({ key: e.entry_key, title: e.title, text: e.text_body })) });
      }
    }

    const titleDuplicates = await tx.many<{ kind: string; id: string; title: string }>(
      s.subject_kind === 'work' ? "SELECT 'work' AS kind, id, title FROM musical_works WHERE lower(title) = lower($1) AND id <> $2 AND status <> 'archived'"
        : s.subject_kind === 'recording' ? "SELECT 'recording' AS kind, id, title FROM recordings WHERE lower(title) = lower($1) AND id <> $2 AND status <> 'archived'"
        : s.subject_kind === 'audiovisual' ? "SELECT 'audiovisual' AS kind, id, title FROM audiovisual_works WHERE lower(title) = lower($1) AND id <> $2 AND status <> 'archived'"
        : "SELECT 'asset' AS kind, id, name AS title FROM media_assets WHERE lower(name) = lower($1) AND id <> $2 AND status <> 'archived'",
      [title, s.work_id ?? s.recording_id ?? s.audiovisual_work_id ?? s.media_asset_id ?? s.artist_id]);

    const provenance = (await tx.many<{ provider: string; model_name: string; model_version: string; lid: string | null; commercial_use: string | null; output_ownership: string | null }>(
      `SELECT p.provider, p.model_name, p.model_version, l.id AS lid, l.commercial_use, l.output_ownership
         FROM generation_provenance p LEFT JOIN model_license_versions l ON l.id = p.model_license_version_id WHERE p.subject_id = $1`, [s.id]))
      .map((r) => ({ provider: r.provider, model: r.model_name, modelVersion: r.model_version, licenseKnown: r.lid !== null, commercialUse: r.commercial_use, outputOwnership: r.output_ownership }));
    const contributions = (await tx.many<{ contribution_role: string; creation_mode: string }>(
      "SELECT contribution_role, creation_mode FROM creative_contributions WHERE subject_id = $1 AND status = 'active'", [s.id])).map((r) => ({ role: r.contribution_role, creationMode: r.creation_mode }));
    const claims = (await tx.many<{ right_type: string; status: string; share_bp: number; holder_id: string }>(
      "SELECT right_type, status, share_bp, holder_id FROM ownership_claims WHERE subject_id = $1 AND status IN ('asserted', 'verified', 'disputed')", [s.id]))
      .map((r) => ({ rightType: r.right_type, status: r.status, shareBp: r.share_bp, holderId: r.holder_id }));
    const samples = (await tx.many<{ id: string; declaration_kind: string; source_title: string; status: string }>(
      'SELECT id, declaration_kind, source_title, status FROM sample_declarations WHERE subject_id = $1', [s.id]))
      .map((r) => ({ id: r.id, kind: r.declaration_kind, title: r.source_title, status: r.status }));

    const artistId = s.artist_id
      ?? (s.recording_id ? (await tx.maybeOne<{ artist_id: string | null }>('SELECT artist_id FROM recordings WHERE id = $1', [s.recording_id]))?.artist_id
        : s.audiovisual_work_id ? (await tx.maybeOne<{ artist_id: string | null }>('SELECT artist_id FROM audiovisual_works WHERE id = $1', [s.audiovisual_work_id]))?.artist_id
        : s.media_asset_id ? (await tx.maybeOne<{ artist_id: string | null }>('SELECT artist_id FROM media_assets WHERE id = $1', [s.media_asset_id]))?.artist_id : null) ?? null;
    const artist = artistId ? await tx.maybeOne<{ id: string; artist_type: 'human' | 'virtual' | 'hybrid' }>('SELECT id, artist_type FROM artists WHERE id = $1', [artistId]) : null;
    const personaReferences = artist ? (await tx.many<{ reference_kind: 'visual' | 'vocal' | 'likeness'; authorization_status: string; c_status: string | null; valid_from: string | null; valid_to: string | null; ai: boolean | null }>(
      `SELECT r.reference_kind, r.authorization_status, c.status AS c_status, to_char(c.valid_from, 'YYYY-MM-DD') AS valid_from,
              to_char(c.valid_to, 'YYYY-MM-DD') AS valid_to, c.ai_synthesis_permitted AS ai
         FROM artist_persona_references r JOIN artist_personas p ON p.id = r.persona_id
         LEFT JOIN consent_records c ON c.id = r.consent_record_id
        WHERE p.artist_id = $1 AND p.version = (SELECT max(version) FROM artist_personas WHERE artist_id = $1)`, [artist.id]))
      .map((r) => ({
        kind: r.reference_kind, authorizationStatus: r.authorization_status,
        consent: r.c_status ? { status: r.c_status, validFrom: r.valid_from!, validTo: r.valid_to, aiSynthesisPermitted: !!r.ai } : null,
      })) : [];

    const audioCorpora = await tx.many<{ id: string; name: string }>("SELECT id, name FROM reference_corpora WHERE corpus_type = 'audio_fingerprint' AND status = 'active'");
    return {
      subject: { id: s.id, kind: s.subject_kind, title }, assetVersions, duplicateHashes, titleDuplicates, lyrics, lyricCorpora, audioCorpora,
      provenance, contributions, claims, samples, artist: artist ? { id: artist.id, type: artist.artist_type } : null, personaReferences, today,
    };
  }

  private async subjectTitle(tx: Tx, s: SubjectRow): Promise<string> {
    const q = s.work_id ? ['SELECT title FROM musical_works WHERE id = $1', s.work_id]
      : s.recording_id ? ['SELECT title FROM recordings WHERE id = $1', s.recording_id]
      : s.audiovisual_work_id ? ['SELECT title FROM audiovisual_works WHERE id = $1', s.audiovisual_work_id]
      : s.media_asset_id ? ['SELECT name AS title FROM media_assets WHERE id = $1', s.media_asset_id]
      : ['SELECT name AS title FROM artists WHERE id = $1', s.artist_id];
    return (await tx.one<{ title: string }>(q[0] as string, [q[1]])).title;
  }
}
