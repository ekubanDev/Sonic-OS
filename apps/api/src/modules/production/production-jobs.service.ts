import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { AppError, Errors } from '../../common/errors';
import { mapDbError } from '../../common/db-errors';
import type { AuthContext, ClientMeta } from '../../common/request-context';
import { DatabaseService, PgError, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { TemporalService } from '../agents/orchestration/temporal.service';
import { AppConfigService } from '../../config/app-config.service';
import { hygieneViolations } from './agents/prompt-hygiene';
import { PERMISSIONS_TO_PRODUCE } from './orchestration/production-activities';

const USD = 1_000_000;
const TERMINAL = ['completed', 'failed', 'cancelled'];

/** Every string anywhere inside a JSON value (to screen free text in a human-written brief). */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
}

export interface JobDetail {
  job: Record<string, unknown>;
  [k: string]: unknown;
}

/**
 * Production jobs: creating, inspecting, deciding, cancelling. The heavy lifting (generation, processing) happens in
 * the Temporal workflow; this service is the HTTP-facing, permission-checked side.
 *
 * Authorization layers (each independent):
 *  1. route permission (production:read / write / approve),
 *  2. resource rule: you may start, cancel or change the selection of a job you created, or any job if you hold
 *     production:approve (managers/owners),
 *  3. the database: transitions, approvals and spend are guarded there (migrations 022/024), so a bug here cannot
 *     skip a human decision or a spend limit.
 */
@Injectable()
export class ProductionJobsService {
  private readonly logger = new Logger(ProductionJobsService.name);

  constructor(private readonly db: DatabaseService, private readonly audit: AuditService, private readonly temporal: TemporalService, private readonly config: AppConfigService) {}

  private ctx(a: AuthContext) {
    return { userId: a.userId, tenantId: a.tenantId };
  }

  private run<T>(a: AuthContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.withContext(this.ctx(a), fn).catch(mapDbError);
  }

  private async ownedOrApprover(tx: Tx, a: AuthContext, jobId: string): Promise<{ id: string; status: string; created_by: string | null; run_seq: number }> {
    const job = await tx.maybeOne<{ id: string; status: string; created_by: string | null; run_seq: number }>('SELECT id, status, created_by, run_seq FROM production_jobs WHERE id = $1', [jobId]);
    if (!job) throw Errors.notFound('Production job');
    if (job.created_by !== a.userId && !a.permissions.has('production:approve')) throw Errors.forbidden('Only the person who created this job, or an approver, can do this');
    return job;
  }

  // ---------------------------------------------------------------- create ---
  async create(a: AuthContext, dto: { title: string; objective: string; artistId?: string; maxExposureUsd: number; brief?: Record<string, unknown> }, idempotencyKey: string | null, client: ClientMeta) {
    if (dto.brief) {
      const size = Buffer.byteLength(JSON.stringify(dto.brief));
      if (size > 65_536) throw Errors.badRequest('The brief is too large (64 KB maximum)');
      const problems = strings(dto.brief).flatMap((s) => hygieneViolations('brief', s));
      if (problems.length) throw Errors.badRequest(problems[0]);
    }
    const objectiveProblems = hygieneViolations('objective', dto.objective);
    if (objectiveProblems.length) throw Errors.badRequest(objectiveProblems[0]);
    const id = await this.run(a, async (tx) => {
      if (idempotencyKey) {
        const prior = await tx.maybeOne<{ id: string }>('SELECT id FROM production_jobs WHERE idempotency_key = $1', [idempotencyKey]);
        if (prior) return prior.id;
      }
      let jobId: string;
      try {
        jobId = await tx.savepoint(async () => (await tx.one<{ id: string }>(
          `INSERT INTO production_jobs (tenant_id, title, objective, artist_id, max_exposure_micros, idempotency_key, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [a.tenantId, dto.title, dto.objective, dto.artistId ?? null, Math.round(dto.maxExposureUsd * USD), idempotencyKey, a.userId])).id);
      } catch (e) {
        if (PgError.isUniqueViolation(e) && idempotencyKey) return (await tx.one<{ id: string }>('SELECT id FROM production_jobs WHERE idempotency_key = $1', [idempotencyKey])).id;
        throw e;
      }
      if (dto.brief) {
        await tx.exec("INSERT INTO production_briefs (tenant_id, job_id, source, content, created_by) VALUES ($1, $2, 'human', $3, $4)", [a.tenantId, jobId, JSON.stringify(dto.brief), a.userId]);
      }
      await this.audit.record(tx, { action: 'production_job.created', tenantId: a.tenantId, actorUserId: a.userId, targetType: 'production_job', targetId: jobId, client });
      return jobId;
    });
    return this.get(a, id);
  }

  // ------------------------------------------------------------------ read ---
  list(a: AuthContext, status?: string) {
    return this.run(a, (tx) => tx.many(
      `SELECT j.id, j.title, j.status, j.status_reason AS "statusReason", j.artist_id AS "artistId", j.created_at AS "createdAt", j.updated_at AS "updatedAt", j.completed_at AS "completedAt",
              u.display_name AS "createdByName", p.simulated AS "simulated"
         FROM production_jobs j LEFT JOIN users u ON u.id = j.created_by LEFT JOIN production_plans p ON p.id = j.current_plan_id
        WHERE ($1::text IS NULL OR j.status = $1) ORDER BY j.created_at DESC LIMIT 200`, [status ?? null]));
  }

  /**
   * Everything about one job. Prompts are NOT included (they are provenance, tenant-private, and read through the
   * provenance tool/report). Money fields appear only for users with production_costs:read.
   */
  async get(a: AuthContext, id: string): Promise<JobDetail> {
    const costs = a.permissions.has('production_costs:read');
    return this.run(a, async (tx) => {
      const job = await tx.maybeOne<Record<string, unknown>>(
        `SELECT j.id, j.title, j.objective, j.status, j.status_reason AS "statusReason", j.artist_id AS "artistId", j.current_plan_id AS "currentPlanId", j.work_id AS "workId", j.recording_id AS "recordingId",
                j.run_seq AS "runSeq", j.created_by AS "createdBy", u.display_name AS "createdByName", j.created_at AS "createdAt", j.updated_at AS "updatedAt", j.completed_at AS "completedAt"
                ${costs ? ', j.max_exposure_micros AS "maxExposureMicros"' : ''}
           FROM production_jobs j LEFT JOIN users u ON u.id = j.created_by WHERE j.id = $1`, [id]);
      if (!job) throw Errors.notFound('Production job');
      const money = (col: string, alias: string) => (costs ? `, ${col} AS "${alias}"` : '');
      return {
        job,
        brief: await tx.maybeOne('SELECT version, source, content, created_at AS "createdAt" FROM production_briefs WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [id]),
        plan: await tx.maybeOne(
          `SELECT id, version, provider_key AS "providerKey", model_key AS "modelKey", simulated, exposure_class AS "exposureClass", provider_limits AS "providerLimits", steps, author_kind AS "authorKind", created_at AS "createdAt"
                  ${money('estimated_cost_micros', 'estimatedCostMicros')}${money('max_exposure_micros', 'maxExposureMicros')}
             FROM production_plans WHERE id = (SELECT current_plan_id FROM production_jobs WHERE id = $1)`, [id]),
        approvals: await tx.many(
          `SELECT a.id, a.kind, a.decision, a.comment, a.acknowledged_unbounded AS "acknowledgedUnbounded", a.plan_id AS "planId", a.decided_at AS "decidedAt", u.display_name AS "decidedByName"
             FROM production_approvals a LEFT JOIN users u ON u.id = a.decided_by WHERE a.job_id = $1 ORDER BY a.decided_at`, [id]),
        lyrics: await tx.maybeOne('SELECT version, title, language, sections, author_kind AS "authorKind", notes, created_at AS "createdAt" FROM lyric_versions WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [id]),
        lyricVersions: await tx.many('SELECT version, title, author_kind AS "authorKind", created_at AS "createdAt" FROM lyric_versions WHERE job_id = $1 ORDER BY version', [id]),
        compositionSpec: await tx.maybeOne('SELECT version, spec, author_kind AS "authorKind", created_at AS "createdAt" FROM composition_specs WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [id]),
        requests: await tx.many(
          `SELECT r.id, r.provider_key AS "providerKey", r.model_key AS "modelKey", r.model_version AS "modelVersion", r.simulated, r.kind, r.variant_index AS "variantIndex",
                  r.voice_identity_mode AS "voiceIdentityMode", r.voice_consent_id AS "voiceConsentId", r.commercial_use_declared AS "commercialUseDeclared", r.status, r.created_at AS "createdAt"
                  ${money('r.estimated_cost_micros', 'estimatedCostMicros')},
                  (SELECT json_agg(json_build_object('attempt', a.attempt_number, 'status', a.status, 'errorClass', a.error_class, 'errorMessage', a.error_message) ORDER BY a.attempt_number) FROM generation_attempts a WHERE a.request_id = r.id) AS attempts
             FROM generation_requests r WHERE r.job_id = $1 ORDER BY r.created_at`, [id]),
        outputs: await tx.many(
          `SELECT o.id, o.kind, o.simulated, o.is_selected AS "isSelected", o.media_asset_version_id AS "assetVersionId", o.request_id AS "requestId", v.size_bytes AS "sizeBytes", encode(v.sha256, 'hex') AS sha256, o.created_at AS "createdAt"
             FROM generation_outputs o JOIN media_asset_versions v ON v.id = o.media_asset_version_id WHERE o.job_id = $1 ORDER BY o.created_at, o.output_index`, [id]),
        // Rights status per output. "Generated", "rights-reviewed" and "human-approved" are different facts; a machine result is never clearance.
        rights: {
          outputs: await tx.many(
            `SELECT o.id AS "outputId", o.simulated,
                    (SELECT count(*)::int FROM generation_provenance gp WHERE gp.media_asset_version_id = o.media_asset_version_id) AS "provenanceRecords",
                    (SELECT count(*)::int FROM rights_disputes d JOIN rights_subjects s ON s.id = d.subject_id JOIN media_asset_versions v ON v.asset_id = s.media_asset_id
                      WHERE v.id = o.media_asset_version_id AND d.status IN ('open', 'under_review')) AS "openDisputes",
                    (SELECT ml.commercial_use FROM generation_provenance gp JOIN model_license_versions ml ON ml.id = gp.model_license_version_id WHERE gp.media_asset_version_id = o.media_asset_version_id LIMIT 1) AS "providerCommercialUse"
               FROM generation_outputs o WHERE o.job_id = $1 ORDER BY o.created_at, o.output_index`, [id]),
          catalogue: await tx.many(
            `SELECT s.subject_kind AS "subjectKind", c.id AS "clearanceId", c.outcome, c.status, c.policy_version AS "policyVersion", c.created_at AS "evaluatedAt",
                    EXISTS (SELECT 1 FROM clearance_reviews r WHERE r.clearance_id = c.id AND r.decision = 'approve') AS "humanApproved"
               FROM rights_subjects s JOIN production_jobs j ON j.id = $1 AND (s.recording_id = j.recording_id OR s.work_id = j.work_id)
               LEFT JOIN rights_clearances c ON c.subject_id = s.id AND c.status = 'current' ORDER BY s.subject_kind`, [id]),
        },
        stems: await tx.many(
          `SELECT s.id, s.output_id AS "outputId", s.stem_kind AS "stemKind", s.source, s.tool FROM audio_stems s JOIN generation_outputs o ON o.id = s.output_id WHERE o.job_id = $1`, [id]),
        processing: {
          mixes: await tx.many(`SELECT id, source_output_id AS "outputId", status, parameters, result_asset_version_id AS "resultAssetVersionId", error FROM mixing_sessions WHERE job_id = $1 ORDER BY created_at`, [id]),
          masters: await tx.many(`SELECT id, source_asset_version_id AS "sourceAssetVersionId", profile_key AS "profileKey", status, result_asset_version_id AS "resultAssetVersionId", integrity_verified AS "integrityVerified", error FROM mastering_jobs WHERE job_id = $1 ORDER BY created_at`, [id]),
        },
        analyses: await tx.many(
          `SELECT media_asset_version_id AS "assetVersionId", output_id AS "outputId", purpose, codec, duration_ms AS "durationMs", sample_rate AS "sampleRate", channels,
                  integrated_lufs::float AS "integratedLufs", true_peak_dbtp::float AS "truePeakDbtp", clipped_samples AS "clippedSamples", silence_total_ms AS "silenceTotalMs", checksum_matches AS "checksumMatches", waveform_peaks AS "waveformPeaks"
             FROM audio_analysis WHERE job_id = $1 ORDER BY created_at`, [id]),
        quality: await tx.many(
          `SELECT id, assessment_kind AS kind, method, method_version AS "methodVersion", outcome, summary, output_id AS "outputId", media_asset_version_id AS "assetVersionId", thresholds, evidence,
                  model_provider AS "modelProvider", model_name AS "modelName", model_version AS "modelVersion", created_at AS "createdAt"
             FROM quality_assessments WHERE job_id = $1 ORDER BY created_at`, [id]),
        reviews: await tx.many('SELECT id, review_kind AS "reviewKind", reviewer_type AS "reviewerType", outcome, summary, clearance_id AS "clearanceId", created_at AS "createdAt" FROM production_reviews WHERE job_id = $1 ORDER BY created_at', [id]),
        events: await tx.many('SELECT from_status AS "from", to_status AS "to", reason, created_at AS "at" FROM production_job_events WHERE job_id = $1 ORDER BY created_at', [id]),
        ...(costs ? {
          costs: {
            usage: await tx.many(`SELECT cost_category AS category, is_estimate AS "isEstimate", reported_by AS "reportedBy", sum(amount_micros)::bigint AS "amountMicros" FROM provider_usage_records WHERE job_id = $1 GROUP BY 1, 2, 3 ORDER BY 1, 2`, [id]),
            reservations: await tx.many(`SELECT generation_request_id AS "requestId", amount_micros AS "reservedMicros", actual_micros AS "actualMicros", status FROM budget_reservations WHERE production_job_id = $1 ORDER BY created_at`, [id]),
          },
        } : {}),
      } as JobDetail;
    });
  }

  // ----------------------------------------------------------------- start ---
  /**
   * Starts the production workflow. The job row is locked while we check that no earlier run is still executing, so
   * two simultaneous clicks cannot start two workflows for one job.
   */
  async start(a: AuthContext, id: string, revisionNotes: string | undefined, client: ClientMeta): Promise<{ jobId: string; runSeq: number; workflowId: string }> {
    // The whole pipeline runs AS the person who starts it, so they must be allowed to do every step. Fail fast, before anything is spent.
    const missing = PERMISSIONS_TO_PRODUCE.filter((p) => !a.permissions.has(p));
    if (missing.length) throw Errors.forbidden(`Starting a production needs these permissions, because every step runs as you: ${missing.join(', ')}`);
    // Waiting for a previous run to close needs Temporal and a pause: neither may happen inside a transaction, so read first,
    // wait outside, then take the row lock and re-check that nothing changed (two simultaneous starts: the second sees run_seq moved).
    const seen = await this.run(a, async (tx) => {
      const j = await tx.maybeOne<{ status: string; created_by: string | null; run_seq: number }>('SELECT status, created_by, run_seq FROM production_jobs WHERE id = $1', [id]);
      if (!j) throw Errors.notFound('Production job');
      if (j.created_by !== a.userId && !a.permissions.has('production:approve')) throw Errors.forbidden('Only the person who created this job, or an approver, can start it');
      if (!['draft', 'needs_revision'].includes(j.status)) throw Errors.conflict(`A job that is ${j.status} cannot be started`);
      return j;
    });
    // A job that was just sent back for revision becomes `needs_revision` a moment BEFORE its workflow finishes closing:
    // give the previous run a few seconds to close instead of refusing an immediate, legitimate restart.
    for (let i = 0; seen.run_seq > 0 && (await this.temporal.productionRunning(id, seen.run_seq)); i++) {
      if (i >= 20) throw Errors.conflict('This job is already being produced');
      await new Promise((r) => setTimeout(r, 250));
    }
    const started = await this.run(a, async (tx) => {
      const job = await tx.one<{ status: string; run_seq: number }>('SELECT status, run_seq FROM production_jobs WHERE id = $1 FOR UPDATE', [id]);
      if (job.run_seq !== seen.run_seq || !['draft', 'needs_revision'].includes(job.status)) throw Errors.conflict('This job was just started by someone else');
      const runSeq = job.run_seq + 1;
      await tx.exec('UPDATE production_jobs SET run_seq = $2 WHERE id = $1', [id, runSeq]);
      await this.audit.record(tx, { action: 'production_job.started', tenantId: a.tenantId, actorUserId: a.userId, targetType: 'production_job', targetId: id, metadata: { runSeq, revision: !!revisionNotes }, client });
      return { runSeq };
    });
    try {
      await this.temporal.startProduction({ tenantId: a.tenantId!, jobId: id, userId: a.userId, runSeq: started.runSeq, approvalTimeoutSeconds: this.config.get('PRODUCTION_APPROVAL_TIMEOUT_SECONDS'), ...(revisionNotes ? { revisionNotes } : {}) });
    } catch (e) {
      this.logger.error(`Failed to start production workflow for job ${id}: ${(e as Error).message}`);
      throw new AppError(HttpStatus.SERVICE_UNAVAILABLE, 'INTERNAL_ERROR', 'The orchestration service is unavailable; please retry');
    }
    return { jobId: id, runSeq: started.runSeq, workflowId: `production-${id}-${started.runSeq}` };
  }

  // ------------------------------------------------------------- decisions ---
  /**
   * Records a human decision through production_record_approval() (the only writer of approvals; it re-checks
   * permission, stage, separation of duties and the unbounded-exposure acknowledgement inside the database), then
   * tells the waiting workflow. If the workflow is not running the decision is still durable.
   */
  async decide(a: AuthContext, id: string, dto: { kind: 'plan' | 'final'; decision: 'approved' | 'rejected'; comment?: string; acknowledgeUnboundedExposure?: boolean }, client: ClientMeta) {
    const r = await this.db.withContext(this.ctx(a), async (tx) => {
      if (dto.kind === 'final' && dto.decision === 'approved' && !(await tx.maybeOne('SELECT 1 FROM generation_outputs WHERE job_id = $1 AND is_selected', [id]))) {
        throw Errors.conflict('Select the variant to carry forward before giving final approval');
      }
      let approvalId: string;
      try {
        approvalId = await tx.savepoint(async () => (await tx.one<{ id: string }>('SELECT production_record_approval($1, $2, $3, $4, $5) AS id',
          [id, dto.kind, dto.decision, dto.comment ?? null, dto.acknowledgeUnboundedExposure ?? false])).id);
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === '42501') throw Errors.forbidden((e as Error).message);
        if (code === 'P0002') throw Errors.notFound('Production job');
        if (PgError.isUniqueViolation(e)) throw Errors.conflict('This plan has already been decided');
        throw e;
      }
      const job = await tx.one<{ run_seq: number }>('SELECT run_seq FROM production_jobs WHERE id = $1', [id]);
      await this.audit.record(tx, { action: `production_job.${dto.kind}_${dto.decision}`, tenantId: a.tenantId, actorUserId: a.userId, targetType: 'production_job', targetId: id, metadata: { approvalId, comment: dto.comment ?? null, acknowledgedUnbounded: !!dto.acknowledgeUnboundedExposure }, client });
      return { approvalId, runSeq: job.run_seq };
    }).catch(mapDbError);
    const signalled = await this.temporal.signalProductionDecision(id, r.runSeq, { kind: dto.kind, decision: dto.decision, approvalId: r.approvalId });
    return { approvalId: r.approvalId, decision: dto.decision, kind: dto.kind, workflowNotified: signalled };
  }

  // ---------------------------------------------------------------- cancel ---
  async cancel(a: AuthContext, id: string, reason: string, client: ClientMeta) {
    const job = await this.run(a, async (tx) => {
      const j = await this.ownedOrApprover(tx, a, id);
      if (TERMINAL.includes(j.status)) throw Errors.conflict(`This job is already ${j.status}`);
      await this.audit.record(tx, { action: 'production_job.cancel_requested', tenantId: a.tenantId, actorUserId: a.userId, targetType: 'production_job', targetId: id, metadata: { reason }, client });
      return j;
    });
    // A running workflow performs the cleanup (stop provider jobs, settle spend) and then cancels the job.
    const running = job.run_seq > 0 && (await this.temporal.productionRunning(id, job.run_seq).catch(() => false));
    if (running) {
      await this.run(a, (tx) => tx.exec("UPDATE production_jobs SET status_reason = $2 WHERE id = $1 AND status NOT IN ('completed','failed','cancelled')", [id, `Cancel requested: ${reason}`.slice(0, 1000)]));
      await this.temporal.cancelProduction(id, job.run_seq);
      return { status: 'cancelling' as const };
    }
    await this.run(a, (tx) => tx.exec("UPDATE production_jobs SET status = 'cancelled', status_reason = $2 WHERE id = $1 AND status NOT IN ('completed','failed','cancelled')", [id, reason]));
    return { status: 'cancelled' as const };
  }

  // ------------------------------------------------------------- selection ---
  /** A person chooses which generated variant(s) to carry forward. Changing the choice is allowed until the job finishes. */
  async selectOutput(a: AuthContext, jobId: string, outputId: string, selected: boolean, client: ClientMeta) {
    return this.run(a, async (tx) => {
      await this.ownedOrApprover(tx, a, jobId);
      const n = selected
        ? await tx.exec('UPDATE generation_outputs SET is_selected = true, selected_by = $3, selected_at = now() WHERE id = $1 AND job_id = $2', [outputId, jobId, a.userId])
        : await tx.exec('UPDATE generation_outputs SET is_selected = false, selected_by = NULL, selected_at = NULL WHERE id = $1 AND job_id = $2', [outputId, jobId]);
      if (n === 0) throw Errors.notFound('Output');
      await this.audit.record(tx, { action: selected ? 'production_output.selected' : 'production_output.unselected', tenantId: a.tenantId, actorUserId: a.userId, targetType: 'generation_output', targetId: outputId, metadata: { jobId }, client });
      return { id: outputId, isSelected: selected };
    });
  }
}
