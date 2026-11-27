import { Inject, Injectable, Logger } from '@nestjs/common';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { createHash } from 'node:crypto';
import type { AuthContext, ClientMeta } from '../../../common/request-context';
import { AppConfigService } from '../../../config/app-config.service';
import { DatabaseService, Tx } from '../../../database/database.service';
import { AuditService } from '../../audit/audit.service';
import { AgentRunsService } from '../../agents/agent-runs.service';
import { BudgetExceededError, BudgetService } from '../../agents/budget.service';
import { loadMemberContext } from '../../agents/member-context';
import { OriginalityService } from '../../originality/originality.service';
import { RightsService } from '../../rights/rights.service';
import { MediaService } from '../../storage/media.service';
import { AnalysisView } from '../audio/analysis-view';
import { AudioProductionService } from '../audio/audio-production.service';
import { AudioMeasurements } from '../audio/audio-analyzer';
import type { MixParams } from '../audio/mastering-profiles';
import { DEFAULT_THRESHOLDS, runTechnicalChecks, TECHNICAL_CHECKS_VERSION } from '../audio/quality-checks';
import {
  GenerationInput, JobState, MUSIC_PROVIDERS, MusicProvider, ProviderCapabilities, ProviderError, validateAgainstCapabilities,
} from '../providers/music-provider';
import { ProviderRegistry } from '../providers/provider-registry';
import { attemptKey, computeExposure, decideAfterFailure, fitVariants, MAX_ATTEMPTS_PER_REQUEST, MAX_FAILOVER_PROVIDERS, requestKey } from './generation-policy';
import type {
  CreativeResult, DecisionState, PlanResult, PreflightResult, ProductionActivitiesApi, QualityResult, VariantResult,
} from './production-activities-api';
import type { ProductionRef } from './types';

const fail = (message: string, type: string) => ApplicationFailure.nonRetryable(message, type);
// The audit log stores a real inet value; background work is attributed to loopback with a clear user agent.
const CLIENT: ClientMeta = { ip: '127.0.0.1', userAgent: 'sonic-production-workflow' };
const TERMINAL_RUN = new Set(['completed', 'completed_with_errors', 'failed', 'cancelled']);
const ATTEMPT_DONE = new Set(['succeeded', 'failed', 'cancelled', 'timed_out']);
const PROVIDER_WAIT_MS = 10 * 60_000;

/** What a person must be allowed to do for the whole pipeline to run AS them (agents and tools never exceed this). */
export const PERMISSIONS_TO_PRODUCE = ['production:write', 'production:read', 'agents:run', 'rights:read', 'rights:write', 'originality:run', 'media:upload', 'catalogue:write'] as const;

interface JobRow { id: string; title: string; objective: string; status: string; artist_id: string | null; max_exposure_micros: string; current_plan_id: string | null; work_id: string | null; recording_id: string | null }
interface PlanRow { id: string; version: number; steps: { key: string; [k: string]: unknown }[]; provider_key: string; model_key: string; simulated: boolean; exposure_class: string; max_exposure_micros: string; provider_limits: { failover?: string[] } }
interface AttemptRow { id: string; attempt_number: number; status: string; provider_job_id: string | null; error_class: string | null; error_message: string | null }

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Production activities. Each one:
 *  - acts AS THE PERSON WHO STARTED THE PRODUCTION, with their CURRENT permissions (loadMemberContext): if they are
 *    removed or lose a right mid-run, the pipeline stops with a clear message instead of acting with stale authority;
 *  - is IDEMPOTENT (deterministic keys, ON CONFLICT, state guards), so a retry or replay after a crash is harmless;
 *  - never makes a decision a person must make: approvals come from production_record_approval(), money is guarded by
 *    the database (approved plan, maximum exposure) and by budget reservations made BEFORE any provider call.
 */
@Injectable()
export class ProductionActivities {
  private readonly logger = new Logger(ProductionActivities.name);
  /** Test seam: lets a test simulate a worker crash at an exact point in the provider call sequence. Never set in production. */
  readonly hooks: { afterProviderSubmit?: (info: { attemptId: string; providerJobId: string }) => void; afterIngest?: (info: { attemptId: string }) => void } = {};
  private get pollMs(): number { return this.config.get('AGENT_POLL_INTERVAL_MS'); }

  constructor(
    private readonly db: DatabaseService, private readonly audit: AuditService, private readonly config: AppConfigService,
    private readonly agentRuns: AgentRunsService, private readonly audio: AudioProductionService, private readonly media: MediaService,
    private readonly budget: BudgetService, private readonly rights: RightsService, private readonly originality: OriginalityService,
    @Inject(MUSIC_PROVIDERS) private readonly providers: ProviderRegistry,
  ) {}

  toActivities(): ProductionActivitiesApi {
    const names: (keyof ProductionActivitiesApi)[] = [
      'preflight', 'ensureBrief', 'runCreative', 'buildPlan', 'readDecision', 'markApproved', 'beginGeneration', 'generateVariant', 'beginProcessing', 'processOutput',
      'beginQualityReview', 'runQualityChecks', 'runArtisticAssessment', 'registerProvenance', 'beginRightsReview', 'runRightsReview', 'beginHumanReview', 'registerInCatalogue', 'completeJob',
      'needsRevision', 'failJob', 'cleanupAfterCancel',
    ];
    return Object.fromEntries(names.map((n) => [n, (this[n] as (...a: unknown[]) => unknown).bind(this)])) as unknown as ProductionActivitiesApi;
  }

  // ------------------------------------------------------------------ plumbing ---
  private async authOf(ref: ProductionRef): Promise<AuthContext> {
    const auth = await this.db.withContext({ tenantId: ref.tenantId }, (tx) => loadMemberContext(tx, ref.userId, ref.tenantId));
    if (!auth) throw fail('The person who started this production is no longer an active member of the workspace', 'InitiatorGone');
    return auth;
  }

  private async as<T>(ref: ProductionRef, fn: (tx: Tx, auth: AuthContext) => Promise<T>): Promise<T> {
    const auth = await this.authOf(ref);
    return this.db.withContext({ tenantId: ref.tenantId, userId: ref.userId }, (tx) => fn(tx, auth));
  }

  /** Tenant-scoped transaction with NO permission lookup. Used only by failure, cancellation and settlement paths, which must work
   *  even when the person who started the production has since been removed or lost a right (they never act as that person). */
  private sys<T>(ref: ProductionRef, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.withContext({ tenantId: ref.tenantId, userId: ref.userId }, fn);
  }

  private async job(tx: Tx, id: string, lock = false): Promise<JobRow> {
    const j = await tx.maybeOne<JobRow>(`SELECT id, title, objective, status, artist_id, max_exposure_micros, current_plan_id, work_id, recording_id FROM production_jobs WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
    if (!j) throw fail(`Production job ${id} not found`, 'JobState');
    return j;
  }

  private async plan(tx: Tx, job: JobRow): Promise<PlanRow> {
    if (!job.current_plan_id) throw fail('The job has no plan', 'JobState');
    return tx.one<PlanRow>('SELECT id, version, steps, provider_key, model_key, simulated, exposure_class, max_exposure_micros, provider_limits FROM production_plans WHERE id = $1', [job.current_plan_id]);
  }

  private step<T = Row>(plan: PlanRow, key: string): T {
    const s = plan.steps.find((x) => x.key === key);
    if (!s) throw fail(`The plan has no "${key}" step`, 'JobState');
    return s as unknown as T;
  }

  /** Moves the job along. Idempotent: already at `to` is success; an unexpected state is a hard error. */
  private async move(tx: Tx, id: string, from: string[], to: string, reason: string | null = null): Promise<boolean> {
    const cur = await this.job(tx, id, true);
    if (cur.status === to) return false;
    if (!from.includes(cur.status)) throw fail(`The job is ${cur.status} but ${from.join(' or ')} was expected`, 'JobState');
    await tx.exec('UPDATE production_jobs SET status = $2, status_reason = $3 WHERE id = $1', [id, to, reason]);
    return true;
  }

  private notify(tx: Tx, ref: ProductionRef, event: string, title: string, extra: Record<string, unknown> = {}, suffix = ''): Promise<unknown> {
    return tx.exec(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, payload, dedupe_key) VALUES ($1, $2, 'production_job', $3, $4, $5) ON CONFLICT (tenant_id, dedupe_key) DO NOTHING`,
      [ref.tenantId, event, ref.jobId, JSON.stringify({ jobId: ref.jobId, title, ...extra }), `${event}:${ref.jobId}:${ref.runSeq}${suffix}`]);
  }

  // ----------------------------------------------------------------- preflight ---
  async preflight(ref: ProductionRef): Promise<PreflightResult> {
    const auth = await this.authOf(ref);
    const missing = PERMISSIONS_TO_PRODUCE.filter((p) => !auth.permissions.has(p));
    if (missing.length) throw fail(`Producing as this person needs: ${missing.join(', ')}`, 'Refused');
    const keys = this.providers.keys();
    if (keys.length === 0) throw fail('No music provider is configured (MUSIC_PROVIDERS)', 'NotConfigured');
    return this.as(ref, async (tx, a) => {
      const job = await this.job(tx, ref.jobId);
      if (!['draft', 'needs_revision'].includes(job.status)) throw fail(`A job that is ${job.status} cannot be produced`, 'JobState');
      const status = await this.budget.status(tx, a.tenantId!);
      if (status.availableMicros <= 0) throw fail('The monthly budget is exhausted', 'Refused');
      const hasBrief = !!(await tx.maybeOne('SELECT 1 FROM production_briefs WHERE job_id = $1', [ref.jobId]));
      return { providerKeys: keys, hasBrief, startStatus: job.status as 'draft' | 'needs_revision' };
    });
  }

  // -------------------------------------------------------------- agent helper ---
  private async runAgent(ref: ProductionRef, agentKey: string, context: Record<string, unknown>, objective: string, idemKey: string): Promise<{ runId: string; output: Row }> {
    const auth = await this.authOf(ref);
    const created = await this.agentRuns.create(auth, { agentKey, objective: objective.slice(0, 3900), context } as never, idemKey, CLIENT);
    const run = { id: (created.run as unknown as { id: string }).id };
    const ctx = Context.current();
    for (;;) {
      const r = await this.db.withContext({ tenantId: ref.tenantId, userId: ref.userId }, (tx) =>
        tx.one<{ status: string; result: Row | null; error: { reason?: string } | null }>('SELECT status, result, error FROM agent_runs WHERE id = $1', [run.id as string]));
      if (TERMINAL_RUN.has(r.status)) {
        if (r.status === 'completed' && r.result) return { runId: run.id as string, output: r.result };
        throw fail(`The ${agentKey} agent did not complete (${r.status}): ${r.error?.reason ?? 'see the agent run'}`, 'AgentFailed');
      }
      ctx.heartbeat({ runId: run.id, status: r.status });
      await ctx.sleep(this.pollMs);
    }
  }

  // -------------------------------------------------------------------- brief ---
  async ensureBrief(ref: ProductionRef): Promise<{ briefId: string; created: boolean }> {
    const existing = await this.as(ref, (tx) => tx.maybeOne<{ id: string }>('SELECT id FROM production_briefs WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [ref.jobId]));
    // A revision that comes with notes asks the A&R Director for a fresh brief only if there is none; a person's brief is never overwritten.
    if (existing) return { briefId: existing.id, created: false };
    const job = await this.as(ref, (tx) => this.job(tx, ref.jobId));
    const { runId, output } = await this.runAgent(ref, 'ar_director', { mode: 'production_brief', ...(job.artist_id ? { artistId: job.artist_id } : {}) }, `Write the creative brief for this production objective: ${job.objective}`, `prod:${ref.jobId}:${ref.runSeq}:brief`);
    const brief = output.productionBrief;
    if (!brief) throw fail('The A&R Director returned no production brief', 'InvalidOutput');
    return this.as(ref, async (tx, auth) => {
      const dup = await tx.maybeOne<{ id: string }>('SELECT id FROM production_briefs WHERE job_id = $1 AND agent_run_id = $2', [ref.jobId, runId]);
      if (dup) return { briefId: dup.id, created: false };
      const row = await tx.one<{ id: string }>("INSERT INTO production_briefs (tenant_id, job_id, source, agent_run_id, content, created_by) VALUES ($1, $2, 'agent', $3, $4, $5) RETURNING id", [ref.tenantId, ref.jobId, runId, JSON.stringify(brief), auth.userId]);
      return { briefId: row.id, created: true };
    });
  }

  // ----------------------------------------------------------- creative agents ---
  async runCreative(ref: ProductionRef, step: 'lyricist' | 'composer' | 'vocal_director' | 'audio_producer'): Promise<CreativeResult> {
    const rev = ref.revisionNotes ? { revisionNotes: ref.revisionNotes } : {};
    const caps = await this.primaryCaps();
    const model = caps.models[0];
    const job = await this.as(ref, (tx) => this.job(tx, ref.jobId));
    const brief = await this.as(ref, (tx) => tx.maybeOne<{ content: Row }>('SELECT content FROM production_briefs WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [ref.jobId]));
    const context: Record<string, unknown> = { jobId: ref.jobId };
    if (step === 'lyricist') Object.assign(context, { mode: ref.revisionNotes ? 'revision' : 'draft', languages: (brief?.content.languages as string[] | undefined) ?? ['en'] }, rev);
    if (step === 'composer') Object.assign(context, { durationSeconds: model.maxDurationSeconds }, rev);
    if (step === 'vocal_director') Object.assign(context, rev);
    if (step === 'audio_producer') {
      context.providerLimits = {
        provider: caps.providerKey, simulated: caps.simulated, minDurationSeconds: model.minDurationSeconds, maxDurationSeconds: model.maxDurationSeconds, maxVariants: model.maxVariantsPerRequest,
        supportsInstrumentalOnly: model.supportsInstrumentalOnly, supportsVocals: model.supportsVocals, spendCapEnforcedByProvider: caps.spendLimit.maxCostEnforced, stems: caps.stems,
        voice: caps.voice, commercialUse: caps.commercialUse.declared,
      };
    }
    const { runId, output } = await this.runAgent(ref, step, context, `${step.replace('_', ' ')} for the production "${job.title}"`, `prod:${ref.jobId}:${ref.runSeq}:${step}`);
    await this.as(ref, async (tx, auth) => {
      const have = async (table: string) => !!(await tx.maybeOne(`SELECT 1 FROM ${table} WHERE job_id = $1 AND agent_run_id = $2`, [ref.jobId, runId]));
      if (step === 'lyricist' && !(await have('lyric_versions'))) {
        const ins = (title: string, sections: unknown, notes: string) => tx.one<{ id: string }>(
          "INSERT INTO lyric_versions (tenant_id, job_id, title, language, sections, author_kind, agent_run_id, notes, created_by) VALUES ($1, $2, $3, $4, $5, 'agent', $6, $7, $8) RETURNING id",
          [ref.tenantId, ref.jobId, title, output.language, JSON.stringify(sections), runId, notes.slice(0, 4900), auth.userId]);
        // Alternates first, so the agent's PRIMARY draft is the latest version (the one later steps read).
        for (const alt of (output.alternates as { label: string; title: string; sections: unknown }[]) ?? []) await ins(alt.title, alt.sections, `Alternate "${alt.label}" offered alongside the primary draft.`);
        await ins(output.title, output.sections, `${output.notes ?? ''}\nOriginality notes (not a verification): ${output.originalityNotes}\nLimitations: ${output.limitations}`);
      }
      if (step === 'composer' && !(await have('composition_specs'))) {
        const lyric = await tx.maybeOne<{ id: string }>('SELECT id FROM lyric_versions WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [ref.jobId]);
        await tx.exec("INSERT INTO composition_specs (tenant_id, job_id, lyric_version_id, spec, author_kind, agent_run_id, created_by) VALUES ($1, $2, $3, $4, 'agent', $5, $6)", [ref.tenantId, ref.jobId, lyric?.id ?? null, JSON.stringify(output), runId, auth.userId]);
      }
      if (step === 'vocal_director' && !(await have('composition_specs'))) {
        const spec = await tx.one<{ spec: Row; lyric_version_id: string | null }>('SELECT spec, lyric_version_id FROM composition_specs WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [ref.jobId]);
        await tx.exec("INSERT INTO composition_specs (tenant_id, job_id, lyric_version_id, spec, author_kind, agent_run_id, created_by) VALUES ($1, $2, $3, $4, 'agent', $5, $6)",
          [ref.tenantId, ref.jobId, spec.lyric_version_id, JSON.stringify({ ...spec.spec, vocalDirection: output }), runId, auth.userId]);
      }
    });
    return { runId, output };
  }

  private async primaryCaps(): Promise<ProviderCapabilities> {
    return this.providers.get(this.providers.keys()[0]).capabilities();
  }

  // ---------------------------------------------------------------------- plan ---
  async buildPlan(ref: ProductionRef, apOut: Row): Promise<PlanResult | { refused: string }> {
    const keys = this.providers.keys();
    const primary = this.providers.get(keys[0]);
    const caps = await primary.capabilities();

    // 1) READ (short transaction). Nothing slow happens while a transaction is open: provider calls come next, outside it.
    const data = await this.as(ref, async (tx) => {
      const job = await this.job(tx, ref.jobId);
      if (job.status === 'planned' && job.current_plan_id) {                       // a retry after the plan was stored
        const p = await this.plan(tx, job);
        const gen = this.step<Row>(p, 'generate');
        return { existing: { planId: p.id, version: p.version, exposureClass: p.exposure_class as PlanResult['exposureClass'], estimatedMicros: Number(gen.estimatedMicros), maxExposureMicros: Number(p.max_exposure_micros), variants: Number(gen.variants) } as PlanResult };
      }
      const spec = await tx.maybeOne<{ id: string; spec: Row; lyric_version_id: string | null }>('SELECT id, spec, lyric_version_id FROM composition_specs WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [ref.jobId]);
      const brief = await tx.maybeOne<{ id: string }>('SELECT id FROM production_briefs WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [ref.jobId]);
      const lyrics = await tx.maybeOne<{ sections: { name: string; lines: string[] }[] }>('SELECT sections FROM lyric_versions WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [ref.jobId]);
      const voiceId = (spec?.spec.vocalDirection as { voiceIdentity?: { mode?: string; consentRecordId?: string | null } } | undefined)?.voiceIdentity;
      const consent = voiceId?.consentRecordId
        ? await tx.maybeOne<{ status: string; ai: boolean; ok: boolean }>("SELECT status, ai_synthesis_permitted AS ai, (valid_from <= current_date AND (valid_to IS NULL OR valid_to >= current_date)) AS ok FROM consent_records WHERE id = $1 AND consent_kind = 'voice'", [voiceId.consentRecordId])
        : null;
      return { job, spec, brief, lyrics, voiceId, consent };
    });
    if ('existing' in data && data.existing) return data.existing;
    const { job, spec, brief, lyrics, voiceId, consent } = data as Required<Omit<typeof data, 'existing'>>;
    if (!spec || !brief) return { refused: 'The brief or composition specification is missing' };

    // 2) COMPUTE (no transaction): capability checks and provider estimates.
    const strategy = apOut.generationStrategy as { variants: number; durationSeconds: number; instrumentalOnly: boolean };
    const vocals = (spec.spec.vocals as { present?: boolean } | undefined)?.present !== false;
    const instrumental = strategy.instrumentalOnly || !vocals;
    const model = caps.models.find((m) => m.kinds.includes(instrumental ? 'instrumental' : 'full_song')) ?? caps.models[0];
    const duration = Math.max(model.minDurationSeconds, Math.min(model.maxDurationSeconds, strategy.durationSeconds));
    const voiceMode = (instrumental ? 'none' : voiceId?.mode ?? 'generic_voice') as GenerationInput['voice']['mode'];
    const input: GenerationInput = {
      requestKey: 'plan', modelKey: model.modelKey, kind: instrumental ? 'instrumental' : 'full_song', prompt: String(spec.spec.generationPrompt),
      ...(model.supportsLyrics && lyrics && !instrumental ? { lyrics: lyrics.sections.map((x) => `[${x.name}]\n${x.lines.join('\n')}`).join('\n\n') } : {}),
      durationSeconds: duration, variants: 1, instrumental, outputFormat: model.outputFormats[0], voice: { mode: voiceMode }, maxCostMicros: null,
    };
    const invalid = validateAgainstCapabilities(input, caps);
    if (invalid) return { refused: `The configured provider cannot do what the plan needs: ${invalid.message}` };
    if (voiceMode === 'persona_voice' || voiceMode === 'cloned_voice') {
      if (!consent || consent.status !== 'active' || !consent.ai || !consent.ok) return { refused: 'A persona voice was proposed but there is no active voice consent that permits AI synthesis. Record the consent, or use a generic voice.' };
    }
    const failovers = (await this.providers.eligibleFailovers(keys[0], keys.slice(1))).slice(0, MAX_FAILOVER_PROVIDERS);
    const est = (await primary.estimateCost(input)).micros;
    const variants = fitVariants(Math.min(strategy.variants, model.maxVariantsPerRequest), est, failovers.length, Number(job.max_exposure_micros));
    if (variants === null) {
      const one = computeExposure({ variants: 1, estimatePerAttempt: est, failoverProviders: failovers.length }).maxExposureMicros;
      return { refused: `Even one variant could cost up to ${one} micro-dollars (including retries), above this job's limit of ${job.max_exposure_micros}. Raise the limit or shorten the track.` };
    }
    const exp = computeExposure({ variants, estimatePerAttempt: est, failoverProviders: failovers.length });
    const exposureClass = caps.spendLimit.maxCostEnforced ? 'bounded' : 'unbounded_by_provider';
    const limits = { maxDurationSeconds: model.maxDurationSeconds, maxVariants: model.maxVariantsPerRequest, maxCostEnforced: caps.spendLimit.maxCostEnforced, parameters: caps.spendLimit.parameters, failover: failovers.map((f) => f.provider.key) };
    const process = apOut.processingPlan as { mix?: MixParams; masteringProfile: string; deliveryFormats: string[] };
    const steps = [
      { key: 'brief', owner: 'agent:ar_director or a person' }, { key: 'lyrics', owner: 'agent:lyricist' }, { key: 'composition', owner: 'agent:composer' }, { key: 'vocal_direction', owner: 'agent:vocal_director' },
      { key: 'audio_plan', owner: 'agent:audio_producer', summary: apOut.summary },
      { key: 'generate', owner: 'provider', providerKeys: [keys[0], ...failovers.map((f) => f.provider.key)], variants, durationSeconds: duration, instrumental, outputFormat: input.outputFormat, estimatePerAttemptMicros: est, estimatedMicros: exp.estimatedMicros, requestMicros: exp.requestMicros, maxAttemptsPerRequest: MAX_ATTEMPTS_PER_REQUEST, voiceMode, voiceConsentRecordId: voiceId?.consentRecordId ?? null },
      { key: 'process', owner: 'sonic', mix: process.mix ?? {}, masteringProfile: process.masteringProfile, deliveryFormats: process.deliveryFormats },
      { key: 'quality_checks', owner: 'sonic' }, { key: 'artistic_opinion', owner: 'agent:quality_reviewer (labelled opinion; never gates)' }, { key: 'provenance', owner: 'sonic' }, { key: 'rights_review', owner: 'agent:rights_verifier + originality checks' },
      { key: 'human_review', owner: 'a person' }, { key: 'catalogue_registration', owner: 'sonic, after human approval' },
    ];

    // 3) WRITE (short transaction): re-check the job, store the plan, move it to planned, queue the notification.
    return this.as(ref, async (tx, auth) => {
      const cur = await this.job(tx, ref.jobId, true);
      if (cur.status === 'planned' && cur.current_plan_id) {
        const p = await this.plan(tx, cur);
        return { planId: p.id, version: p.version, exposureClass: p.exposure_class as PlanResult['exposureClass'], estimatedMicros: exp.estimatedMicros, maxExposureMicros: Number(p.max_exposure_micros), variants };
      }
      if (!['draft', 'needs_revision'].includes(cur.status)) throw fail(`The job is ${cur.status} and cannot be planned`, 'JobState');
      const plan = await tx.one<{ id: string; version: number }>(
        `INSERT INTO production_plans (tenant_id, job_id, brief_id, steps, provider_key, model_key, simulated, estimated_cost_micros, max_exposure_micros, exposure_class, provider_limits, author_kind, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'agent', $12) RETURNING id, version`,
        [ref.tenantId, ref.jobId, brief.id, JSON.stringify(steps), keys[0], model.modelKey, caps.simulated, exp.estimatedMicros, exp.maxExposureMicros, exposureClass, JSON.stringify(limits), auth.userId]);
      await tx.exec("UPDATE production_jobs SET current_plan_id = $2, status = 'planned', status_reason = NULL WHERE id = $1 AND status IN ('draft', 'needs_revision')", [ref.jobId, plan.id]);
      await this.notify(tx, ref, 'production.plan_awaiting_approval', job.title, { simulated: caps.simulated, exposureClass });
      return { planId: plan.id, version: plan.version, exposureClass, estimatedMicros: exp.estimatedMicros, maxExposureMicros: exp.maxExposureMicros, variants };
    });
  }

  // ------------------------------------------------------------------ decisions ---
  async readDecision(ref: ProductionRef, kind: 'plan' | 'final'): Promise<DecisionState> {
    return this.as(ref, async (tx) => {
      const row = kind === 'plan'
        ? await tx.maybeOne<{ decision: string; comment: string | null }>("SELECT a.decision, a.comment FROM production_approvals a JOIN production_jobs j ON j.id = a.job_id WHERE a.job_id = $1 AND a.kind = 'plan' AND a.plan_id = j.current_plan_id", [ref.jobId])
        : await tx.maybeOne<{ decision: string; comment: string | null }>(
          `SELECT a.decision, a.comment FROM production_approvals a WHERE a.job_id = $1 AND a.kind = 'final'
              AND a.decided_at >= COALESCE((SELECT max(e.created_at) FROM production_job_events e WHERE e.job_id = $1 AND e.to_status = 'human_review'), 'epoch') ORDER BY a.decided_at DESC LIMIT 1`, [ref.jobId]);
      return row ? { state: row.decision as 'approved' | 'rejected', comment: row.comment } : { state: 'pending' };
    });
  }

  async markApproved(ref: ProductionRef): Promise<void> {
    await this.as(ref, (tx) => this.move(tx, ref.jobId, ['planned'], 'approved'));
  }

  // ----------------------------------------------------------------- generation ---
  async beginGeneration(ref: ProductionRef): Promise<{ variants: number }> {
    return this.as(ref, async (tx) => {
      await this.move(tx, ref.jobId, ['approved'], 'generating');
      return { variants: Number(this.step<Row>(await this.plan(tx, await this.job(tx, ref.jobId)), 'generate').variants) };
    });
  }

  async generateVariant(ref: ProductionRef, variant: number): Promise<VariantResult> {
    const auth = await this.authOf(ref);
    const info = await this.as(ref, async (tx) => {
      const job = await this.job(tx, ref.jobId);
      const plan = await this.plan(tx, job);
      return { job, plan, gen: this.step<Row>(plan, 'generate'), spec: await tx.one<{ id: string; spec: Row; lyric_version_id: string | null }>('SELECT id, spec, lyric_version_id FROM composition_specs WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [ref.jobId]) };
    });
    const keys = info.gen.providerKeys as string[];
    for (let pi = 0; pi < keys.length; pi++) {
      const r = await this.tryProvider(ref, auth, info, variant, pi, keys.length > pi + 1);
      if (r.kind === 'ok') return { variant, ok: true, outputIds: r.outputIds };
      if (r.kind === 'failover') continue;
      return { variant, ok: false, outputIds: [], reason: r.reason };
    }
    return { variant, ok: false, outputIds: [], reason: 'no provider available' };
  }

  private async tryProvider(
    ref: ProductionRef, auth: AuthContext, info: { job: JobRow; plan: PlanRow; gen: Row; spec: { id: string; spec: Row; lyric_version_id: string | null } },
    variant: number, pi: number, hasFailover: boolean,
  ): Promise<{ kind: 'ok'; outputIds: string[] } | { kind: 'failover' } | { kind: 'give_up'; reason: string }> {
    const provider = this.providers.get((info.gen.providerKeys as string[])[pi]);
    const caps = await provider.capabilities();
    const ctx = Context.current();
    const requestMicros = Number(info.gen.requestMicros);
    const reqKey = requestKey(ref.jobId, info.plan.id, variant, pi);

    const request = await this.as(ref, async (tx) => {
      const existing = await tx.maybeOne<{ id: string; status: string }>('SELECT id, status FROM generation_requests WHERE idempotency_key = $1', [reqKey]);
      if (existing) return existing;
      const model = caps.models.find((m) => m.modelKey === info.plan.model_key) ?? caps.models[0];
      const prompt = String(info.spec.spec.generationPrompt);
      return tx.one<{ id: string; status: string }>(
        `INSERT INTO generation_requests (tenant_id, job_id, plan_id, composition_spec_id, lyric_version_id, provider_key, model_key, model_version, simulated, kind, variant_index, params, prompt_text, source_refs,
            voice_identity_mode, voice_consent_id, commercial_use_declared, status, estimated_cost_micros, provider_cost_cap_micros, idempotency_key, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pending',$18,$19,$20,$21) RETURNING id, status`,
        [ref.tenantId, ref.jobId, info.plan.id, info.spec.id, info.spec.lyric_version_id, provider.key, model.modelKey, model.modelVersion ?? null, caps.simulated, info.gen.instrumental ? 'instrumental' : 'full_song', variant,
          JSON.stringify({ durationSeconds: info.gen.durationSeconds, outputFormat: info.gen.outputFormat }), prompt, JSON.stringify([{ type: 'composition_spec', id: info.spec.id }, ...(info.spec.lyric_version_id ? [{ type: 'lyric_version', id: info.spec.lyric_version_id }] : [])]),
          info.gen.voiceMode, info.gen.voiceConsentRecordId ?? null, caps.commercialUse.declared, requestMicros, caps.spendLimit.maxCostEnforced ? requestMicros : null, reqKey, auth.userId]);
    });
    const outputsOf = (id: string) => this.as(ref, (tx) => tx.many<{ id: string }>('SELECT id FROM generation_outputs WHERE request_id = $1 ORDER BY output_index', [id]));
    if (request.status === 'succeeded') return { kind: 'ok', outputIds: (await outputsOf(request.id)).map((o) => o.id) };

    // Reserve BEFORE any provider call. A refusal here costs nothing.
    try {
      await this.as(ref, (tx) => this.budget.reserveProvider(tx, { tenantId: ref.tenantId, jobId: ref.jobId, requestId: request.id, amountMicros: requestMicros }));
    } catch (e) {
      if (e instanceof BudgetExceededError) {
        await this.as(ref, (tx) => tx.exec("UPDATE generation_requests SET status = 'failed' WHERE id = $1 AND status IN ('pending','submitted')", [request.id]));
        return { kind: 'give_up', reason: `The monthly budget would be exceeded (needs ${e.requestedMicros}, available ${e.availableMicros} micro-dollars)` };
      }
      throw e;
    }

    for (;;) {
      const attempts = await this.as(ref, (tx) => tx.many<AttemptRow>('SELECT id, attempt_number, status, provider_job_id, error_class, error_message FROM generation_attempts WHERE request_id = $1 ORDER BY attempt_number', [request.id]));
      const last = attempts[attempts.length - 1];
      if (last?.status === 'succeeded') return { kind: 'ok', outputIds: (await outputsOf(request.id)).map((o) => o.id) };
      let attempt: AttemptRow;
      let resumed = false;
      if (last && ATTEMPT_DONE.has(last.status)) {
        const err = this.errorFacts(last.error_class ?? 'unknown');
        const d = decideAfterFailure(err, attempts.length, hasFailover);
        if (last.error_class === 'unknown' || d.action === 'give_up') {
          await this.finishRequest(ref, request.id, 'failed');
          return { kind: 'give_up', reason: `${(d as { reason?: string }).reason ?? 'The outcome of an earlier attempt is unknown'}${last.error_message ? `: ${last.error_message}` : ''}` };
        }
        if (d.action === 'failover') { await this.finishRequest(ref, request.id, 'failed'); return { kind: 'failover' }; }
        await ctx.sleep(d.delayMs);
        attempt = await this.newAttempt(ref, request.id, provider.key);
      } else if (last) {
        attempt = last;
        resumed = true;
      } else {
        attempt = await this.newAttempt(ref, request.id, provider.key);
      }
      const done = await this.runAttempt(ref, auth, { provider, caps, info, variant, pi, request: request.id, attempt, resumed, hasFailover });
      if (done.kind === 'ok') return { kind: 'ok', outputIds: done.outputIds };
      // a failed attempt loops back to decide retry / failover / give up from its recorded error class
    }
  }

  private errorFacts(errorClass: string) {
    const e = new ProviderError('', errorClass as never);
    return { errorClass: e.errorClass, retryable: e.retryable, failoverEligible: e.failoverEligible };
  }

  private newAttempt(ref: ProductionRef, requestId: string, providerKey: string): Promise<AttemptRow> {
    return this.as(ref, (tx) => tx.one<AttemptRow>("INSERT INTO generation_attempts (tenant_id, request_id, provider_key) VALUES ($1, $2, $3) RETURNING id, attempt_number, status, provider_job_id, error_class, error_message", [ref.tenantId, requestId, providerKey]));
  }

  private async finishRequest(ref: ProductionRef, requestId: string, status: 'failed' | 'succeeded' | 'cancelled'): Promise<void> {
    await this.sys(ref, async (tx) => {
      await tx.exec('UPDATE generation_requests SET status = $2 WHERE id = $1 AND status IN (\'pending\', \'submitted\')', [requestId, status]);
      const s = await this.budget.settleProvider(tx, requestId);
      if (s && s.overrunMicros > 0) {
        await this.audit.record(tx, { action: 'production.cost_overrun', tenantId: ref.tenantId, actorUserId: ref.userId, targetType: 'generation_request', targetId: requestId, metadata: { reservedMicros: s.reservedMicros, actualMicros: s.actualMicros, overrunMicros: s.overrunMicros }, client: CLIENT });
      }
    });
  }

  private recordUsage(ref: ProductionRef, tx: Tx, p: { requestId: string; attemptId: string; providerKey: string; modelKey: string; category: 'generation' | 'failed_attempt' | 'retry'; amount: number; estimate: boolean; units?: Record<string, number> }) {
    return tx.exec(
      `INSERT INTO provider_usage_records (tenant_id, job_id, request_id, attempt_id, provider_key, model_key, cost_category, is_estimate, amount_micros, units, reported_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
      [ref.tenantId, ref.jobId, p.requestId, p.attemptId, p.providerKey, p.modelKey, p.category, p.estimate, Math.max(0, Math.round(p.amount)), JSON.stringify(p.units ?? {}), p.estimate ? 'sonic_estimate' : 'provider']);
  }

  /** One attempt against one provider. Crash-safe: see the "unknown outcome" rule below. */
  private async runAttempt(
    ref: ProductionRef, auth: AuthContext,
    c: { provider: MusicProvider; caps: ProviderCapabilities; info: { job: JobRow; plan: PlanRow; gen: Row; spec: { id: string; spec: Row; lyric_version_id: string | null } }; variant: number; pi: number; request: string; attempt: AttemptRow; resumed: boolean; hasFailover: boolean },
  ): Promise<{ kind: 'ok'; outputIds: string[] } | { kind: 'failed' }> {
    const { provider, caps, info, attempt } = c;
    const ctx = Context.current();
    const estimate = Number(info.gen.estimatePerAttemptMicros);
    const category = attempt.attempt_number > 1 ? 'retry' : 'generation';
    const mark = (status: string, errorClass: string | null, msg: string | null) => this.as(ref, (tx) => tx.exec(
      "UPDATE generation_attempts SET status = $2, error_class = $3, error_message = $4, finished_at = now() WHERE id = $1 AND status NOT IN ('succeeded','failed','cancelled','timed_out')", [attempt.id, status, errorClass, msg?.slice(0, 1900) ?? null]));

    let state: JobState;
    let providerJobId = attempt.provider_job_id;
    if (!providerJobId) {
      // No provider job id was ever recorded. If this attempt existed before this run, we may have crashed AFTER the provider
      // accepted (and charged) but BEFORE we noted it. A provider with idempotency makes resubmitting safe (it returns the same job).
      // One without it would charge twice: we do NOT resubmit. The attempt is recorded as an UNKNOWN outcome with a conservative
      // estimated charge, and the variant fails rather than risking a double charge.
      if (c.resumed && caps.idempotency !== 'provider') {
        await mark('failed', 'unknown', 'Worker interrupted while the provider was being called; the outcome is unknown and the provider may have charged. Not retried automatically.');
        await this.as(ref, (tx) => this.recordUsage(ref, tx, { requestId: c.request, attemptId: attempt.id, providerKey: provider.key, modelKey: info.plan.model_key, category: 'failed_attempt', amount: estimate, estimate: true }));
        return { kind: 'failed' };
      }
      const model = caps.models.find((m) => m.modelKey === info.plan.model_key) ?? caps.models[0];
      const input: GenerationInput = {
        requestKey: attemptKey(ref.jobId, info.plan.id, c.variant, c.pi, attempt.attempt_number), modelKey: model.modelKey, kind: info.gen.instrumental ? 'instrumental' : 'full_song',
        prompt: String(info.spec.spec.generationPrompt), durationSeconds: Number(info.gen.durationSeconds), variants: 1, instrumental: !!info.gen.instrumental, outputFormat: String(info.gen.outputFormat),
        voice: { mode: info.gen.voiceMode as GenerationInput['voice']['mode'] }, maxCostMicros: caps.spendLimit.maxCostEnforced ? estimate : null,
        ...(model.supportsSeed ? { seed: parseInt(createHash('sha256').update(`${ref.jobId}:${c.variant}`).digest('hex').slice(0, 8), 16) } : {}),
      };
      let submitted;
      try {
        submitted = await provider.submit(input);
      } catch (e) {
        if (e instanceof ProviderError) { await mark('failed', e.errorClass, e.message); return { kind: 'failed' }; }
        throw e;
      }
      this.hooks.afterProviderSubmit?.({ attemptId: attempt.id, providerJobId: submitted.providerJobId });   // test seam: the crash window
      providerJobId = submitted.providerJobId;
      await this.as(ref, (tx) => tx.exec("UPDATE generation_attempts SET provider_job_id = $2, status = 'submitted' WHERE id = $1 AND status = 'submitting'", [attempt.id, providerJobId]));
      await this.as(ref, (tx) => tx.exec("UPDATE generation_requests SET status = 'submitted' WHERE id = $1 AND status = 'pending'", [c.request]));
      state = submitted.state;
    } else {
      state = await provider.poll(providerJobId);
    }

    const started = Date.now();
    let pollErrors = 0;
    while (state.status === 'queued' || state.status === 'running') {
      ctx.heartbeat({ attempt: attempt.id, providerJobId });
      if (Date.now() - started > PROVIDER_WAIT_MS) {
        await provider.cancel(providerJobId).catch(() => 'too_late');
        await mark('timed_out', 'retryable', 'The provider did not finish in time');
        await this.as(ref, (tx) => this.recordUsage(ref, tx, { requestId: c.request, attemptId: attempt.id, providerKey: provider.key, modelKey: info.plan.model_key, category: 'failed_attempt', amount: estimate, estimate: true }));
        return { kind: 'failed' };
      }
      await ctx.sleep(this.pollMs);
      try {
        state = await provider.poll(providerJobId);
        pollErrors = 0;
      } catch (e) {
        if (e instanceof ProviderError && e.retryable && ++pollErrors < 5) continue;     // polling is read-only: a transient error says nothing about the job
        throw e instanceof ProviderError ? fail(`Polling the provider failed: ${e.message}`, 'Refused') : e;
      }
    }

    if (state.status === 'succeeded') {
      const outputIds = await this.ingest(ref, auth, c, state);
      this.hooks.afterIngest?.({ attemptId: attempt.id });                                 // test seam: crash after storing, before marking done
      await this.as(ref, async (tx) => {
        const cost = state.status === 'succeeded' ? state.usage : { units: {} };
        if (cost.costMicros !== undefined) await this.recordUsage(ref, tx, { requestId: c.request, attemptId: attempt.id, providerKey: provider.key, modelKey: info.plan.model_key, category, amount: cost.costMicros, estimate: false, units: cost.units });
        else await this.recordUsage(ref, tx, { requestId: c.request, attemptId: attempt.id, providerKey: provider.key, modelKey: info.plan.model_key, category, amount: estimate, estimate: true, units: cost.units });
        await tx.exec("UPDATE generation_attempts SET status = 'succeeded', finished_at = now() WHERE id = $1 AND status NOT IN ('succeeded','failed','cancelled','timed_out')", [attempt.id]);
      });
      await this.finishRequest(ref, c.request, 'succeeded');
      return { kind: 'ok', outputIds };
    }
    if (state.status === 'cancelled') { await mark('cancelled', 'cancelled', 'Cancelled at the provider'); return { kind: 'failed' }; }
    // failed after the provider accepted the job: it may still have been charged
    const failed = state as Extract<JobState, { status: 'failed' }>;
    const err = failed.error;
    await mark('failed', err.errorClass, err.message);
    await this.as(ref, (tx) => this.recordUsage(ref, tx, failed.usage?.costMicros !== undefined
      ? { requestId: c.request, attemptId: attempt.id, providerKey: provider.key, modelKey: info.plan.model_key, category: 'failed_attempt', amount: failed.usage.costMicros, estimate: false, units: failed.usage.units }
      : { requestId: c.request, attemptId: attempt.id, providerKey: provider.key, modelKey: info.plan.model_key, category: 'failed_attempt', amount: caps.costReporting === 'none' ? estimate : 0, estimate: true }));
    return { kind: 'failed' };
  }

  /** Stores the provider's audio through the SAME verification as an upload, then records outputs and any DELIVERED stems. Idempotent. */
  private async ingest(
    ref: ProductionRef, auth: AuthContext,
    c: { provider: MusicProvider; caps: ProviderCapabilities; info: { job: JobRow }; variant: number; request: string; attempt: AttemptRow },
    state: Extract<JobState, { status: 'succeeded' }>,
  ): Promise<string[]> {
    const outputIdByIndex = new Map<number, string>();
    for (const art of state.artifacts.filter((a) => !a.stem)) {
      const bytes = await art.read();
      const asset = await this.media.ingestBytes(auth, {
        name: `${c.info.job.title} — variant ${c.variant + 1}${c.caps.simulated ? ' (SIMULATED)' : ''}`, assetKind: 'audio', filename: art.filename, mimeType: art.mimeType, bytes, idempotencyKey: `gen:${c.attempt.id}:${art.index}`,
      }, CLIENT);
      const versionId = asset.versions[asset.versions.length - 1].id;
      const id = await this.as(ref, async (tx) => {
        await tx.exec(
          `INSERT INTO generation_outputs (tenant_id, job_id, request_id, attempt_id, output_index, kind, media_asset_version_id, simulated, provider_reported_sha256) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
           ON CONFLICT (attempt_id, output_index) DO NOTHING`, [ref.tenantId, ref.jobId, c.request, c.attempt.id, art.index, art.kind, versionId, c.caps.simulated, art.reportedSha256 ? Buffer.from(art.reportedSha256, 'hex') : null]);
        return (await tx.one<{ id: string }>('SELECT id FROM generation_outputs WHERE attempt_id = $1 AND output_index = $2', [c.attempt.id, art.index])).id;
      });
      outputIdByIndex.set(art.index, id);
    }
    for (const art of state.artifacts.filter((a) => a.stem)) {
      const parent = [...outputIdByIndex.entries()].sort((a, b) => a[0] - b[0])[art.stem!.of];
      if (!parent) continue;
      const asset = await this.media.ingestBytes(auth, { name: `${c.info.job.title} — ${art.stem!.kind} stem`, assetKind: 'stem', filename: art.filename, mimeType: art.mimeType, bytes: await art.read(), idempotencyKey: `gen:${c.attempt.id}:${art.index}` }, CLIENT);
      await this.as(ref, (tx) => tx.exec(
        "INSERT INTO audio_stems (tenant_id, output_id, stem_kind, source, media_asset_version_id) VALUES ($1,$2,$3,'provider_delivered',$4) ON CONFLICT (output_id, stem_kind, source) DO NOTHING",
        [ref.tenantId, parent[1], art.stem!.kind, asset.versions[asset.versions.length - 1].id]));
    }
    return [...outputIdByIndex.values()];
  }

  // ----------------------------------------------------------------- processing ---
  async beginProcessing(ref: ProductionRef): Promise<{ outputIds: string[] }> {
    return this.as(ref, async (tx) => {
      await this.move(tx, ref.jobId, ['generating'], 'processing');
      return { outputIds: (await tx.many<{ id: string }>('SELECT id FROM generation_outputs WHERE job_id = $1 ORDER BY created_at, output_index', [ref.jobId])).map((o) => o.id) };
    });
  }

  async processOutput(ref: ProductionRef, outputId: string): Promise<{ masterVersionId: string | null }> {
    const auth = await this.authOf(ref);
    const { plan, out } = await this.as(ref, async (tx) => ({
      plan: await this.plan(tx, await this.job(tx, ref.jobId)), out: await tx.one<{ media_asset_version_id: string }>('SELECT media_asset_version_id FROM generation_outputs WHERE id = $1 AND job_id = $2', [outputId, ref.jobId]),
    }));
    const proc = this.step<{ mix: MixParams; masteringProfile: string; deliveryFormats: string[] }>(plan, 'process');
    await this.audio.analyzeVersion(auth, ref.jobId, out.media_asset_version_id, 'source', outputId);
    let current = out.media_asset_version_id;
    let mixId: string | null = null;
    if (proc.mix && Object.keys(proc.mix).length) {
      const mix = await this.audio.mix(auth, ref.jobId, outputId, proc.mix, CLIENT);
      if (mix.status === 'completed' && mix.resultAssetVersionId) { current = mix.resultAssetVersionId; mixId = mix.id; }
    }
    const master = await this.audio.master(auth, ref.jobId, current, proc.masteringProfile, mixId, CLIENT);
    const masterVersion = master.status === 'completed' ? master.resultAssetVersionId : null;
    for (const fmt of proc.deliveryFormats) await this.audio.master(auth, ref.jobId, masterVersion ?? current, fmt, null, CLIENT);
    return { masterVersionId: masterVersion };
  }

  async beginQualityReview(ref: ProductionRef): Promise<void> {
    await this.as(ref, (tx) => this.move(tx, ref.jobId, ['processing'], 'quality_review'));
  }

  async runQualityChecks(ref: ProductionRef): Promise<QualityResult> {
    const auth = await this.authOf(ref);
    const data = await this.as(ref, async (tx) => {
      const plan = await this.plan(tx, await this.job(tx, ref.jobId));
      const outputs = await tx.many<{ id: string; media_asset_version_id: string }>('SELECT id, media_asset_version_id FROM generation_outputs WHERE job_id = $1 ORDER BY created_at, output_index', [ref.jobId]);
      const masters = await tx.many<{ source: string; result: string }>("SELECT m.source_asset_version_id AS source, m.result_asset_version_id AS result FROM mastering_jobs m WHERE m.job_id = $1 AND m.status = 'completed' AND m.profile_key IN ('streaming_standard','streaming_quiet','broadcast_r128')", [ref.jobId]);
      return { plan, outputs, masters };
    });
    const gen = this.step<Row>(data.plan, 'generate');
    let usable = 0;
    let worst: 'pass' | 'warn' | 'fail' = 'pass';
    for (const o of data.outputs) {
      const master = data.masters.find((m) => m.source === o.media_asset_version_id || data.masters.some((x) => x.result === m.source));
      const versionId = master?.result ?? o.media_asset_version_id;
      const a = await this.audio.analyzeVersion(auth, ref.jobId, versionId, master ? 'processed' : 'source', master ? null : o.id);
      const report = runTechnicalChecks(this.measurements(a), { requestedDurationMs: Number(gen.durationSeconds) * 1000, expectedOutputs: Number(gen.variants), deliveredOutputs: data.outputs.length }, DEFAULT_THRESHOLDS, a.checksumMatches);
      await this.as(ref, (tx) => tx.exec(
        `INSERT INTO quality_assessments (tenant_id, job_id, output_id, media_asset_version_id, assessment_kind, method, method_version, thresholds, evidence, outcome, summary)
         SELECT $1,$2,$3,$4,'technical','technical-checks',$5,$6,$7,$8,$9 WHERE NOT EXISTS (SELECT 1 FROM quality_assessments WHERE output_id = $3 AND media_asset_version_id = $4 AND assessment_kind = 'technical' AND method_version = $5)`,
        [ref.tenantId, ref.jobId, o.id, versionId, TECHNICAL_CHECKS_VERSION, JSON.stringify(DEFAULT_THRESHOLDS), JSON.stringify({ checks: report.checks, processed: !!master }), report.overall,
          `${report.checks.filter((x) => x.outcome === 'pass').length} of ${report.checks.length} technical checks passed${report.overall === 'fail' ? '; ' + report.checks.filter((x) => x.outcome === 'fail').map((x) => x.check).join(', ') + ' failed' : ''}`]));
      if (report.overall !== 'fail') usable++;
      if (report.overall === 'fail' || (report.overall === 'warn' && worst === 'pass')) worst = report.overall;
    }
    return { overall: worst, usableOutputs: usable };
  }

  /**
   * The AI artistic opinion (see migration 025). Recorded as its OWN kind of assessment with the model that gave it, never
   * as pass/fail, never gating. If the agent cannot produce a valid opinion the production simply continues without one:
   * an opinion is optional, and a failed opinion must never stop or fake a production.
   */
  async runArtisticAssessment(ref: ProductionRef): Promise<{ recorded: boolean; outcome?: string }> {
    let result: { runId: string; output: Row };
    try {
      result = await this.runAgent(ref, 'quality_reviewer', { jobId: ref.jobId }, 'Give your labelled, document-based artistic opinion on this production. You cannot hear the audio.', `prod:${ref.jobId}:${ref.runSeq}:artistic`);
    } catch (e) {
      if (e instanceof ApplicationFailure && e.type === 'AgentFailed') {
        this.logger.warn(`No artistic opinion for job ${ref.jobId}: ${e.message}`);
        return { recorded: false };
      }
      throw e;
    }
    const { runId, output } = result;
    await this.sys(ref, async (tx) => {
      const used = await tx.maybeOne<{ provider: string | null; model: string | null }>('SELECT provider, model FROM model_usage WHERE run_id = $1 ORDER BY created_at LIMIT 1', [runId]);
      await tx.exec(
        `INSERT INTO quality_assessments (tenant_id, job_id, assessment_kind, method, method_version, thresholds, evidence, outcome, summary, model_provider, model_name, model_version, agent_run_id)
         SELECT $1, $2, 'ai_artistic', 'document-based-review', '1.0.0', '{}', $3, $4, $5, $6, $7, $8, $9
          WHERE NOT EXISTS (SELECT 1 FROM quality_assessments WHERE job_id = $2 AND agent_run_id = $9)`,
        [ref.tenantId, ref.jobId, JSON.stringify({ listenedToAudio: false, basisStatement: output.basisStatement, dimensions: output.dimensions, limitations: output.limitations, inputs: ['brief', 'lyrics', 'composition_spec', 'technical measurements'] }),
          output.overall, String(output.summary).slice(0, 1900), used?.provider ?? 'unreported', used?.model ?? 'unreported', used?.model ?? 'unreported', runId]);
    });
    return { recorded: true, outcome: String(output.overall) };
  }

  private measurements(a: AnalysisView): AudioMeasurements {
    return {
      container: a.container ?? 'unknown', codec: a.codec ?? 'unknown', durationMs: a.durationMs, sampleRate: a.sampleRate, channels: a.channels, bitDepth: a.bitDepth,
      integratedLufs: a.integratedLufs, loudnessRangeLu: a.loudnessRangeLu, truePeakDbtp: a.truePeakDbtp, samplePeakDbfs: a.samplePeakDbfs, clippedSamples: a.clippedSamples,
      silenceLeadingMs: a.silenceLeadingMs, silenceTrailingMs: a.silenceTrailingMs, silenceTotalMs: a.silenceTotalMs, waveformPeaks: a.waveformPeaks, sha256: '',
    };
  }

  // ------------------------------------------------------------------ provenance ---
  /**
   * The model licence record for a provider and model. SONIC records what the provider configuration DECLARES (commercial use
   * `unknown` unless verified, ownership always `unclear`): it never assumes AI output is protected or freely usable. A person can
   * later record a verified licence with evidence through the rights API; this row simply keeps "unknown" visible instead of absent.
   */
  private async ensureModelLicense(ref: ProductionRef, auth: AuthContext, caps: ProviderCapabilities, modelKey: string, modelVersion: string): Promise<string> {
    const find = () => this.as(ref, (tx) => tx.maybeOne<{ id: string }>('SELECT id FROM model_license_versions WHERE provider = $1 AND model_name = $2 AND model_version = $3 ORDER BY valid_from DESC, created_at DESC LIMIT 1', [caps.providerKey, modelKey, modelVersion]));
    const have = await find();
    if (have) return have.id;
    try {
      const created = await this.rights.createModelLicense(auth, {
        provider: caps.providerKey, modelName: modelKey, modelVersion,
        licenseName: caps.simulated ? 'Simulated provider (synthetic test audio; no licence applies)' : `${caps.displayName}: terms as declared in SONIC configuration (not independently verified)`,
        ...(caps.commercialUse.termsUrl?.startsWith('http') ? { termsUrl: caps.commercialUse.termsUrl } : {}),
        commercialUse: caps.commercialUse.declared, outputOwnership: 'unclear',
        restrictions: { source: 'provider capabilities declaration', verifiedOn: caps.commercialUse.verifiedOn ?? null, simulated: caps.simulated },
        validFrom: new Date().toISOString().slice(0, 10),
      } as never, CLIENT) as { id: string };
      return created.id;
    } catch (e) {
      const again = await find();                                           // a concurrent registration created it first
      if (again) return again.id;
      throw e;
    }
  }

  async registerProvenance(ref: ProductionRef): Promise<{ recorded: number }> {
    const auth = await this.authOf(ref);
    const data = await this.as(ref, async (tx) => ({
      rows: await tx.many<Row>(
        `SELECT o.id AS output_id, o.simulated, o.media_asset_version_id AS version_id, v.asset_id, encode(v.sha256, 'hex') AS sha, r.provider_key, r.model_key, r.model_version, r.voice_identity_mode, r.voice_consent_id,
                encode(r.prompt_sha256, 'hex') AS prompt_sha, r.variant_index, r.params, r.source_refs, r.commercial_use_declared, r.created_at
           FROM generation_outputs o JOIN media_asset_versions v ON v.id = o.media_asset_version_id JOIN generation_requests r ON r.id = o.request_id WHERE o.job_id = $1 ORDER BY o.created_at`, [ref.jobId]),
      mixes: await tx.many<Row>("SELECT m.id, m.source_output_id, m.tool, m.tool_version, m.parameters, m.result_asset_version_id, v.asset_id, encode(v.sha256, 'hex') AS sha, m.finished_at FROM mixing_sessions m JOIN media_asset_versions v ON v.id = m.result_asset_version_id WHERE m.job_id = $1 AND m.status = 'completed'", [ref.jobId]),
      masters: await tx.many<Row>("SELECT m.id, m.source_asset_version_id, m.profile_key, m.tool, m.tool_version, m.profile_params, m.result_asset_version_id, v.asset_id, encode(v.sha256, 'hex') AS sha, m.finished_at FROM mastering_jobs m JOIN media_asset_versions v ON v.id = m.result_asset_version_id WHERE m.job_id = $1 AND m.status = 'completed'", [ref.jobId]),
    }));
    const caps = await this.primaryCaps();
    let recorded = 0;
    const ensure = async (subjectId: string, versionId: string): Promise<boolean> => !!(await this.as(ref, (tx) => tx.maybeOne('SELECT 1 FROM generation_provenance WHERE subject_id = $1 AND media_asset_version_id = $2', [subjectId, versionId])));
    for (const r of data.rows) {
      const providerCaps = this.providers.get(r.provider_key) ? await this.providers.get(r.provider_key).capabilities() : caps;
      const licenseId = await this.ensureModelLicense(ref, auth, providerCaps, r.model_key, r.model_version ?? 'unversioned');
      const outMixes = data.mixes.filter((m) => m.source_output_id === r.output_id);
      const mixVersions = new Set(outMixes.map((m) => m.result_asset_version_id));
      const outMasters = data.masters.filter((m) => m.source_asset_version_id === r.version_id || mixVersions.has(m.source_asset_version_id));
      const masterVersions = new Set(outMasters.map((m) => m.result_asset_version_id));
      const deliveries = data.masters.filter((m) => masterVersions.has(m.source_asset_version_id));
      const processing = [
        ...outMixes.map((m) => ({ step: 'mix', tool: m.tool, toolVersion: m.tool_version, parameters: m.parameters, resultSha256: m.sha })),
        ...outMasters.map((m) => ({ step: 'master', profile: m.profile_key, tool: m.tool, toolVersion: m.tool_version, resultSha256: m.sha })),
        ...deliveries.map((m) => ({ step: 'delivery_format', profile: m.profile_key, tool: m.tool, toolVersion: m.tool_version, resultSha256: m.sha })),
      ];
      const subject = await this.rights.ensureSubject(auth, { kind: 'asset', entityId: r.asset_id }, CLIENT);
      if (!(await ensure(subject.id, r.version_id))) {
        await this.rights.createProvenance(auth, {
          subjectId: subject.id, mediaAssetVersionId: r.version_id, provider: r.provider_key, modelName: r.model_key, modelVersion: r.model_version ?? 'unversioned', modelLicenseVersionId: licenseId,
          sourceInputs: { simulated: r.simulated, promptSha256: r.prompt_sha, sources: r.source_refs, voiceIdentityMode: r.voice_identity_mode, voiceConsentRecordId: r.voice_consent_id ?? null, commercialUseDeclared: r.commercial_use_declared, productionJobId: ref.jobId, outputSha256: r.sha },
          parameters: { ...r.params, variant: r.variant_index, simulated: r.simulated, processing },
          humanInvolvement: 'The brief, plan approval and final review are by people. Lyrics, composition, vocal direction and the audio-production plan were drafted by AI agents; the audio was produced by the provider named here and then processed automatically by SONIC (see parameters.processing).' + (r.simulated ? ' THE AUDIO IS SYNTHETIC TEST AUDIO FROM A SIMULATED PROVIDER, not a real generation.' : ''),
          generatedAt: new Date(r.created_at).toISOString(),
        }, CLIENT);
        recorded++;
      }
      // Processed copies are NEW assets: record what each was derived from, so the chain from provider output to deliverable is visible.
      for (const d of [...outMixes.map((m) => ({ kind: 'mix', row: m, source: r.version_id })), ...outMasters.map((m) => ({ kind: 'master', row: m, source: m.source_asset_version_id })), ...deliveries.map((m) => ({ kind: 'delivery_format', row: m, source: m.source_asset_version_id }))]) {
        const sub = await this.rights.ensureSubject(auth, { kind: 'asset', entityId: d.row.asset_id }, CLIENT);
        if (await ensure(sub.id, d.row.result_asset_version_id)) continue;
        await this.rights.createProvenance(auth, {
          subjectId: sub.id, mediaAssetVersionId: d.row.result_asset_version_id, provider: 'sonic-audio-pipeline', modelName: d.row.tool, modelVersion: d.row.tool_version,
          sourceInputs: { derivedFromAssetVersionId: d.source, originalOutputId: r.output_id, simulated: r.simulated, productionJobId: ref.jobId },
          parameters: d.kind === 'mix' ? d.row.parameters : { profile: d.row.profile_key, simulated: r.simulated },
          humanInvolvement: 'Automated, deterministic processing by SONIC with parameters proposed by the Audio Producer agent and approved with the plan. The original provider output is preserved unchanged.',
          generatedAt: new Date(d.row.finished_at ?? r.created_at).toISOString(),
        }, CLIENT);
        recorded++;
      }
    }
    return { recorded };
  }

  // --------------------------------------------------------------- rights review ---
  async beginRightsReview(ref: ProductionRef): Promise<void> {
    await this.as(ref, (tx) => this.move(tx, ref.jobId, ['quality_review'], 'rights_review'));
  }

  async runRightsReview(ref: ProductionRef): Promise<{ outcome: 'pass' | 'concerns' | 'fail' }> {
    const auth = await this.authOf(ref);
    const outs = await this.as(ref, (tx) => tx.many<Row>('SELECT o.id, o.simulated, v.asset_id FROM generation_outputs o JOIN media_asset_versions v ON v.id = o.media_asset_version_id WHERE o.job_id = $1 ORDER BY o.created_at', [ref.jobId]));
    for (const o of outs) {
      const subject = await this.rights.ensureSubject(auth, { kind: 'asset', entityId: o.asset_id }, CLIENT);
      await this.originality.run(auth, subject.id, `prod-orig:${o.id}`, CLIENT);
    }
    const { runId, output } = await this.runAgent(ref, 'rights_verifier', { productionJobId: ref.jobId }, 'Assess the generated outputs of this production job and their provenance for rights risks.', `prod:${ref.jobId}:${ref.runSeq}:rights`);
    let outcome: 'pass' | 'concerns' | 'fail' = output.recommendedOutcome === 'ELIGIBLE' ? 'pass' : output.recommendedOutcome === 'BLOCKED' ? 'fail' : 'concerns';
    let summary = String(output.summary);
    // A simulated output can never be "passed" for release, whatever an agent says, and the review always says so.
    if (outs.some((o) => o.simulated)) {
      if (outcome === 'pass') outcome = 'concerns';
      summary = `SIMULATED output: this is synthetic test audio from a simulated provider and cannot be cleared for release. Agent summary: ${summary}`;
    }
    await this.as(ref, (tx) => tx.exec(
      `INSERT INTO production_reviews (tenant_id, job_id, review_kind, reviewer_type, outcome, summary, agent_run_id) SELECT $1,$2,'rights','agent',$3,$4,$5
        WHERE NOT EXISTS (SELECT 1 FROM production_reviews WHERE job_id = $2 AND agent_run_id = $5)`, [ref.tenantId, ref.jobId, outcome, summary.slice(0, 4900), runId]));
    return { outcome };
  }

  async beginHumanReview(ref: ProductionRef): Promise<void> {
    await this.as(ref, async (tx) => {
      if (await this.move(tx, ref.jobId, ['rights_review'], 'human_review')) await this.notify(tx, ref, 'production.awaiting_final_approval', (await this.job(tx, ref.jobId)).title);
    });
  }

  // -------------------------------------------------------------------- completion ---
  /**
   * Rights facts can change between the rights review and the final approval. Before anything is registered, re-check the facts
   * a person relied on. Returns the reasons (empty = nothing changed that matters here).
   */
  private async rightsProblems(ref: ProductionRef): Promise<string[]> {
    return this.sys(ref, async (tx) => {
      const out: string[] = [];
      const disputes = await tx.many<{ reason: string }>(
        `SELECT DISTINCT d.reason FROM rights_disputes d JOIN rights_subjects s ON s.id = d.subject_id JOIN media_asset_versions v ON v.asset_id = s.media_asset_id
           JOIN generation_outputs o ON o.media_asset_version_id = v.id WHERE o.job_id = $1 AND d.status IN ('open', 'under_review')`, [ref.jobId]);
      for (const d of disputes) out.push(`an unresolved rights dispute was opened ("${d.reason.slice(0, 80)}")`);
      const consents = await tx.many<{ ok: boolean }>(
        `SELECT (c.status = 'active' AND c.ai_synthesis_permitted AND c.valid_from <= current_date AND (c.valid_to IS NULL OR c.valid_to >= current_date)) AS ok
           FROM generation_requests r JOIN consent_records c ON c.id = r.voice_consent_id WHERE r.job_id = $1 AND r.status = 'succeeded'`, [ref.jobId]);
      if (consents.some((c) => !c.ok)) out.push('a voice consent used for this production is no longer valid');
      return out;
    });
  }

  async registerInCatalogue(ref: ProductionRef): Promise<{ workId: string; recordingId: string } | { refused: string }> {
    const auth = await this.authOf(ref);
    const already = await this.as(ref, async (tx) => { const j = await this.job(tx, ref.jobId); return j.work_id && j.recording_id ? { workId: j.work_id, recordingId: j.recording_id } : null; });
    if (already) return already;
    const problems = await this.rightsProblems(ref);
    if (problems.length) return { refused: `Rights changed after review: ${problems.join('; ')}. Nothing was registered.` };

    const r = await this.as(ref, async (tx) => {
      const job = await this.job(tx, ref.jobId, true);
      if (job.work_id && job.recording_id) return { workId: job.work_id, recordingId: job.recording_id, versionId: null as string | null, outputId: null as string | null };
      const sel = await tx.maybeOne<{ id: string; media_asset_version_id: string }>('SELECT id, media_asset_version_id FROM generation_outputs WHERE job_id = $1 AND is_selected ORDER BY created_at LIMIT 1', [ref.jobId]);
      if (!sel) throw fail('No output is selected: choose the variant to carry forward before final approval', 'Refused');
      const master = await tx.maybeOne<{ result: string }>("SELECT result_asset_version_id AS result FROM mastering_jobs WHERE job_id = $1 AND status = 'completed' AND profile_key IN ('streaming_standard','streaming_quiet','broadcast_r128') AND (source_asset_version_id = $2 OR source_asset_version_id IN (SELECT result_asset_version_id FROM mixing_sessions WHERE source_output_id = $3 AND status = 'completed')) ORDER BY created_at DESC LIMIT 1", [ref.jobId, sel.media_asset_version_id, sel.id]);
      const lyrics = await tx.maybeOne<{ title: string; language: string; sections: { name: string; lines: string[] }[] }>('SELECT title, language, sections FROM lyric_versions WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [ref.jobId]);
      const spec = await tx.maybeOne<{ spec: Row }>('SELECT spec FROM composition_specs WHERE job_id = $1 ORDER BY version DESC LIMIT 1', [ref.jobId]);
      const work = await tx.one<{ id: string }>("INSERT INTO musical_works (tenant_id, title, language, status, created_by) VALUES ($1, $2, $3, 'draft', $4) RETURNING id", [ref.tenantId, lyrics?.title ?? job.title, lyrics?.language ?? null, auth.userId]);
      await tx.exec('INSERT INTO composition_versions (tenant_id, work_id, lyrics, musical_key, tempo_bpm, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [ref.tenantId, work.id, lyrics ? lyrics.sections.map((s) => `[${s.name}]\n${s.lines.join('\n')}`).join('\n\n') : null, spec ? `${spec.spec.key?.tonic ?? ''} ${spec.spec.key?.mode ?? ''}`.trim() || null : null, spec?.spec.tempoBpm ?? null, `Registered from production job ${ref.jobId}. AI-assisted: originality and authorship are not verified.`, auth.userId]);
      const rec = await tx.one<{ id: string }>("INSERT INTO recordings (tenant_id, title, work_id, artist_id, status, created_by) VALUES ($1,$2,$3,$4,'draft',$5) RETURNING id", [ref.tenantId, job.title, work.id, job.artist_id, auth.userId]);
      const versionId = master?.result ?? sel.media_asset_version_id;
      await tx.exec("INSERT INTO recording_versions (tenant_id, recording_id, version_kind, media_asset_version_id, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6)", [ref.tenantId, rec.id, master ? 'master' : 'demo', versionId, `From production job ${ref.jobId}`, auth.userId]);
      await tx.exec('UPDATE production_jobs SET work_id = $2, recording_id = $3 WHERE id = $1', [ref.jobId, work.id, rec.id]);
      await this.audit.record(tx, { action: 'production_job.registered_in_catalogue', tenantId: ref.tenantId, actorUserId: ref.userId, targetType: 'production_job', targetId: ref.jobId, metadata: { workId: work.id, recordingId: rec.id }, client: CLIENT });
      return { workId: work.id, recordingId: rec.id, versionId, outputId: sel.id };
    });
    if (r.versionId && r.outputId) await this.recordCatalogueRights(ref, auth, r.workId, r.recordingId, r.versionId, r.outputId);
    return { workId: r.workId, recordingId: r.recordingId };
  }

  /**
   * Gives the new work and recording their rights records, so the normal clearance flow SEES how they were made. Nothing is cleared.
   *  - recording: the generation provenance of the chosen output (with the processing history);
   *  - work: one provenance record per AI agent that drafted the lyrics, composition or vocal direction;
   *  - contributions (only if the workspace has its own rights-holder record; SONIC never invents a legal entity):
   *    every AI contribution is recorded as AI-generated. A brief or an approval is human DIRECTION, not recorded authorship.
   */
  private async recordCatalogueRights(ref: ProductionRef, auth: AuthContext, workId: string, recordingId: string, versionId: string, outputId: string): Promise<void> {
    const recSubject = await this.rights.ensureSubject(auth, { kind: 'recording', entityId: recordingId }, CLIENT);
    const workSubject = await this.rights.ensureSubject(auth, { kind: 'work', entityId: workId }, CLIENT);
    const gen = await this.as(ref, (tx) => tx.maybeOne<Row>(
      `SELECT gp.provider, gp.model_name, gp.model_version, gp.model_license_version_id, gp.source_inputs, gp.parameters, gp.human_involvement, gp.generated_at FROM generation_provenance gp JOIN generation_outputs o ON o.media_asset_version_id = gp.media_asset_version_id WHERE o.id = $1 ORDER BY gp.created_at LIMIT 1`, [outputId]));
    const has = (subjectId: string) => this.as(ref, (tx) => tx.maybeOne('SELECT 1 FROM generation_provenance WHERE subject_id = $1 LIMIT 1', [subjectId]));
    if (gen && !(await has(recSubject.id))) {
      await this.rights.createProvenance(auth, {
        subjectId: recSubject.id, mediaAssetVersionId: versionId, provider: gen.provider, modelName: gen.model_name, modelVersion: gen.model_version, ...(gen.model_license_version_id ? { modelLicenseVersionId: gen.model_license_version_id } : {}),
        sourceInputs: { ...gen.source_inputs, derivedFromOutputId: outputId, registeredFromProductionJobId: ref.jobId }, parameters: gen.parameters, humanInvolvement: gen.human_involvement, generatedAt: new Date(gen.generated_at).toISOString(),
      }, CLIENT);
    }
    if (!(await has(workSubject.id))) {
      const runs = await this.sys(ref, (tx) => tx.many<Row>(
        `SELECT DISTINCT ON (d.key) d.key AS agent_key, v.version AS agent_version, r.id AS run_id, r.completed_at, u.provider, u.model, u.runtime
           FROM agent_runs r JOIN agent_versions v ON v.id = r.root_agent_version_id JOIN agent_definitions d ON d.id = v.agent_id LEFT JOIN model_usage u ON u.run_id = r.id
          WHERE r.idempotency_key LIKE 'prod:' || $1 || ':%' AND d.key IN ('lyricist', 'composer', 'vocal_director') AND r.status = 'completed' ORDER BY d.key, r.created_at DESC`, [ref.jobId]));
      for (const a of runs) {
        const simulated = a.runtime === 'fake';
        await this.rights.createProvenance(auth, {
          subjectId: workSubject.id, provider: a.provider ?? 'agent-runtime', modelName: a.model ?? 'unreported', modelVersion: 'unreported', agentRunId: a.run_id,
          sourceInputs: { agent: a.agent_key, agentVersion: a.agent_version, productionJobId: ref.jobId, simulated, runtime: a.runtime ?? 'unknown' }, parameters: { simulated },
          humanInvolvement: `Drafted by the ${String(a.agent_key).replace('_', ' ')} AI agent from a creative brief; reviewed and approved by people. The text was not written by hand.` + (simulated ? ' THE AGENT RUNTIME WAS SIMULATED: this is canned sample content, not a real model output.' : ''),
          generatedAt: new Date(a.completed_at ?? Date.now()).toISOString(),
        }, CLIENT);
      }
      const self = await this.as(ref, (tx) => tx.maybeOne<{ id: string }>('SELECT id FROM rights_holders WHERE is_self LIMIT 1'));
      if (self) {
        for (const c of [
          { subjectId: workSubject.id, role: 'lyricist', description: 'Lyrics drafted by the Lyricist AI agent from a brief; edited and approved by people.' },
          { subjectId: workSubject.id, role: 'composer', description: 'Composition specification drafted by the Composer AI agent; audio generated by a provider.' },
          { subjectId: recSubject.id, role: 'producer', description: 'Audio generated by a music-generation provider from the approved plan; processed automatically.' },
        ]) {
          const dup = await this.as(ref, (tx) => tx.maybeOne('SELECT 1 FROM creative_contributions WHERE subject_id = $1 AND holder_id = $2 AND contribution_role = $3 AND creation_mode = \'ai_generated\'', [c.subjectId, self.id, c.role]));
          if (!dup) await this.rights.createContribution(auth, { subjectId: c.subjectId, holderId: self.id, contributionRole: c.role, creationMode: 'ai_generated', description: c.description }, CLIENT);
        }
      }
    }
  }

  async completeJob(ref: ProductionRef): Promise<void> {
    await this.as(ref, async (tx) => {
      if (await this.move(tx, ref.jobId, ['human_review'], 'completed')) {
        await this.notify(tx, ref, 'production.completed', (await this.job(tx, ref.jobId)).title);
        await this.audit.record(tx, { action: 'production_job.completed', tenantId: ref.tenantId, actorUserId: ref.userId, targetType: 'production_job', targetId: ref.jobId, client: CLIENT });
      }
    });
  }

  // ------------------------------------------------------------- failure and cancel ---
  async needsRevision(ref: ProductionRef, reason: string): Promise<void> {
    await this.sys(ref, async (tx) => {
      const job = await this.job(tx, ref.jobId, true);
      if (['completed', 'failed', 'cancelled'].includes(job.status)) return;
      if (['draft', 'needs_revision'].includes(job.status)) await tx.exec('UPDATE production_jobs SET status_reason = $2 WHERE id = $1', [ref.jobId, reason.slice(0, 1900)]);   // nothing to move: it never left the start
      else await this.move(tx, ref.jobId, ['planned', 'approved', 'quality_review', 'rights_review', 'human_review'], 'needs_revision', reason.slice(0, 1900));
      await this.notify(tx, ref, 'production.needs_revision', job.title, { reason }, `:${reason.length}`);
    });
  }

  async failJob(ref: ProductionRef, reason: string): Promise<void> {
    await this.settleAll(ref);
    await this.sys(ref, async (tx) => {
      const job = await this.job(tx, ref.jobId, true);
      if (['completed', 'failed', 'cancelled'].includes(job.status)) return;
      await tx.exec('UPDATE production_jobs SET status = $2, status_reason = $3 WHERE id = $1', [ref.jobId, 'failed', reason.slice(0, 1900)]);
      await this.notify(tx, ref, 'production.failed', job.title, { reason });
    });
  }

  /** Settles every reservation of the job (released if nothing was spent), so a stopped job never holds budget. */
  private async settleAll(ref: ProductionRef): Promise<void> {
    const ids = await this.sys(ref, (tx) => tx.many<{ id: string }>("SELECT generation_request_id AS id FROM budget_reservations WHERE production_job_id = $1 AND status = 'active'", [ref.jobId]));
    for (const { id } of ids) await this.finishRequest(ref, id, 'failed');
  }

  /**
   * Cancellation: stop provider jobs that can be stopped, record a CONSERVATIVE estimated charge for ones that cannot
   * (cancelling something already running may still be billed), settle spend, and only then mark the job cancelled.
   */
  async cleanupAfterCancel(ref: ProductionRef): Promise<void> {
    const open = await this.sys(ref, (tx) => tx.many<Row>(
      `SELECT a.id, a.provider_job_id, a.attempt_number, a.provider_key, r.id AS request_id, r.model_key, r.estimated_cost_micros FROM generation_attempts a JOIN generation_requests r ON r.id = a.request_id
        WHERE r.job_id = $1 AND a.status IN ('submitting','submitted','running')`, [ref.jobId]));
    for (const a of open) {
      let outcome: 'cancelled' | 'too_late' | 'unsupported' | 'none' = 'none';
      if (a.provider_job_id) outcome = await this.providers.get(a.provider_key).cancel(a.provider_job_id).catch(() => 'too_late' as const);
      const charged = outcome !== 'cancelled';           // unknown, too late or unsupported: the provider may bill us
      await this.sys(ref, async (tx) => {
        await tx.exec("UPDATE generation_attempts SET status = 'cancelled', error_class = 'cancelled', error_message = $2, finished_at = now() WHERE id = $1 AND status IN ('submitting','submitted','running')", [a.id, `Cancelled by request (${outcome})`]);
        if (charged) await this.recordUsage(ref, tx, { requestId: a.request_id, attemptId: a.id, providerKey: a.provider_key, modelKey: a.model_key, category: 'failed_attempt', amount: Number(a.estimated_cost_micros) / MAX_ATTEMPTS_PER_REQUEST, estimate: true });
      });
    }
    await this.sys(ref, (tx) => tx.exec("UPDATE generation_requests SET status = 'cancelled' WHERE job_id = $1 AND status IN ('pending','submitted')", [ref.jobId]));
    await this.settleAll(ref);
    await this.sys(ref, async (tx) => {
      const job = await this.job(tx, ref.jobId, true);
      if (['completed', 'failed', 'cancelled'].includes(job.status)) return;
      await tx.exec("UPDATE production_jobs SET status = 'cancelled', status_reason = COALESCE(NULLIF(status_reason, ''), 'Cancelled') WHERE id = $1", [ref.jobId]);
      await this.notify(tx, ref, 'production.cancelled', job.title);
    });
  }
}
