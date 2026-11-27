/**
 * Production workflow (Module 04): brief -> creative agents -> plan -> HUMAN approval -> generation -> processing ->
 * quality checks -> provenance -> rights review -> HUMAN review -> catalogue registration -> report.
 *
 * Determinism rules (same as agents/orchestration/workflows.ts): this file may import only `@temporalio/workflow`,
 * `./types` and TYPES from the activity API. Every side effect (database, providers, ffmpeg, agents, clocks of record)
 * is an ACTIVITY, and every activity is idempotent so Temporal can retry or replay it after a worker crash.
 *
 * The workflow decides nothing that matters: money is guarded by the database (approved plan, maximum exposure, budget
 * reservations) and people decide by recording an approval through the API. Signals only WAKE the workflow; it re-reads
 * the decision from the database, which is the source of truth, so a lost or duplicated signal cannot change an outcome.
 */
import {
  ActivityFailure, ApplicationFailure, CancellationScope, condition, defineQuery, defineSignal, isCancellation, proxyActivities, setHandler,
} from '@temporalio/workflow';
import type { ProductionActivitiesApi, VariantResult } from './production-activities-api';
import { PRODUCTION_DECISION_SIGNAL, PRODUCTION_STATUS_QUERY, ProductionDecisionSignal, ProductionRef } from './types';

export const productionDecided = defineSignal<[ProductionDecisionSignal]>(PRODUCTION_DECISION_SIGNAL);
export const productionStatus = defineQuery<{ step: string }>(PRODUCTION_STATUS_QUERY);

const NON_RETRYABLE = ['InitiatorGone', 'JobState', 'Refused', 'NotConfigured', 'AgentFailed', 'InvalidOutput'];

const quick = proxyActivities<ProductionActivitiesApi>({
  startToCloseTimeout: '5 minutes',
  retry: { maximumAttempts: 4, initialInterval: '2 seconds', maximumInterval: '30 seconds', backoffCoefficient: 2, nonRetryableErrorTypes: NON_RETRYABLE },
});
/** Agent runs, provider generation and audio processing: long, heartbeating, and safe to resume. */
const long = proxyActivities<ProductionActivitiesApi>({
  startToCloseTimeout: '3 hours',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 5, initialInterval: '5 seconds', maximumInterval: '2 minutes', backoffCoefficient: 2, nonRetryableErrorTypes: NON_RETRYABLE },
});

export interface ProductionOutcome {
  status: 'completed' | 'needs_revision' | 'failed';
  reason?: string;
}

export async function productionWorkflow(ref: ProductionRef): Promise<ProductionOutcome> {
  let step = 'starting';
  const woken = new Set<string>();
  setHandler(productionStatus, () => ({ step }));
  setHandler(productionDecided, (s) => { woken.add(s.kind); });
  const approvalTimeoutMs = (ref.approvalTimeoutSeconds ?? 3 * 24 * 3600) * 1000;

  /**
   * Waits for a human decision. Returns 'timeout' if nobody decides in time.
   *
   * Lost-wakeup safety: the flag is cleared BEFORE the database is read. A signal that arrives while the read is in
   * flight stays recorded, so the wait below returns immediately and the decision is re-read. (Clearing it after the read
   * would erase exactly that signal and leave the workflow waiting out its whole timeout.)
   */
  async function awaitHuman(kind: 'plan' | 'final'): Promise<'approved' | 'rejected' | 'timeout'> {
    const deadline = Date.now() + approvalTimeoutMs;
    for (;;) {
      woken.delete(kind);
      const s = await quick.readDecision(ref, kind);           // the database is the source of truth
      if (s.state !== 'pending') return s.state;
      const left = deadline - Date.now();
      if (left <= 0) return 'timeout';
      await condition(() => woken.has(kind), left);             // throws CancelledFailure if the workflow is cancelled
    }
  }

  try {
    step = 'preflight';
    await quick.preflight(ref);

    step = 'brief';
    await long.ensureBrief(ref);

    step = 'lyrics';
    await long.runCreative(ref, 'lyricist');
    step = 'composition';
    await long.runCreative(ref, 'composer');
    step = 'vocal_direction';
    await long.runCreative(ref, 'vocal_director');
    step = 'audio_plan';
    const producer = await long.runCreative(ref, 'audio_producer');

    step = 'planning';
    const plan = await quick.buildPlan(ref, producer.output);
    if ('refused' in plan) {
      await quick.needsRevision(ref, plan.refused);
      return { status: 'needs_revision', reason: plan.refused };
    }

    step = 'awaiting_plan_approval';
    const planDecision = await awaitHuman('plan');
    if (planDecision !== 'approved') {
      const reason = planDecision === 'timeout' ? 'The plan was not approved in time' : 'The plan was rejected';
      await quick.needsRevision(ref, reason);
      return { status: 'needs_revision', reason };
    }
    await quick.markApproved(ref);

    step = 'generating';
    const { variants } = await quick.beginGeneration(ref);
    const results: VariantResult[] = await Promise.all(Array.from({ length: variants }, (_, i) => long.generateVariant(ref, i)));
    if (!results.some((r) => r.ok)) {
      const reason = `No variant could be generated: ${results.map((r) => r.reason ?? 'unknown').join('; ')}`;
      await quick.failJob(ref, reason);
      return { status: 'failed', reason };
    }

    step = 'processing';
    const { outputIds } = await quick.beginProcessing(ref);
    await Promise.all(outputIds.map((id) => long.processOutput(ref, id)));

    step = 'quality_review';
    await quick.beginQualityReview(ref);
    const quality = await long.runQualityChecks(ref);
    if (quality.usableOutputs === 0) {
      const reason = 'No generated output passed the technical quality checks';
      await quick.needsRevision(ref, reason);
      return { status: 'needs_revision', reason };
    }

    // An AI artistic OPINION, recorded separately and clearly labelled. It never gates the production: people decide.
    step = 'artistic_opinion';
    await long.runArtisticAssessment(ref);

    step = 'provenance';
    await long.registerProvenance(ref);

    step = 'rights_review';
    await quick.beginRightsReview(ref);
    await long.runRightsReview(ref);

    step = 'awaiting_final_approval';
    await quick.beginHumanReview(ref);
    const finalDecision = await awaitHuman('final');
    if (finalDecision !== 'approved') {
      const reason = finalDecision === 'timeout' ? 'The result was not reviewed in time' : 'The result was rejected by a reviewer';
      await quick.needsRevision(ref, reason);
      return { status: 'needs_revision', reason };
    }

    step = 'registering';
    const registered = await quick.registerInCatalogue(ref);
    if ('refused' in registered) {
      // Rights facts changed after the review a person relied on: nothing was registered and the job goes back for revision.
      await quick.needsRevision(ref, registered.refused);
      return { status: 'needs_revision', reason: registered.refused };
    }
    await quick.completeJob(ref);
    step = 'completed';
    return { status: 'completed' };
  } catch (e) {
    if (isCancellation(e)) {
      // Cleanup must run even though the workflow was cancelled: stop provider jobs, settle spend, mark the job cancelled.
      await CancellationScope.nonCancellable(() => quick.cleanupAfterCancel(ref));
      throw e;
    }
    const message = e instanceof ActivityFailure && e.cause ? e.cause.message : (e as Error).message;
    await CancellationScope.nonCancellable(() => quick.failJob(ref, `Production stopped: ${message}`.slice(0, 900)));
    throw ApplicationFailure.nonRetryable(message, 'ProductionFailed');
  }
}
