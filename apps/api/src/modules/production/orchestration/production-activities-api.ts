import type { ProductionRef } from './types';

/** Activity signatures, shared with the workflow as TYPES only (the workflow sandbox must not import activity code). */
export interface PreflightResult { providerKeys: string[]; hasBrief: boolean; startStatus: 'draft' | 'needs_revision' }
export interface CreativeResult { runId: string; output: unknown }
export interface PlanResult { planId: string; version: number; exposureClass: 'bounded' | 'unbounded_by_provider'; estimatedMicros: number; maxExposureMicros: number; variants: number }
export interface DecisionState { state: 'pending' | 'approved' | 'rejected'; comment?: string | null }
export interface VariantResult { variant: number; ok: boolean; outputIds: string[]; reason?: string }
export interface QualityResult { overall: 'pass' | 'warn' | 'fail'; usableOutputs: number }

export interface ProductionActivitiesApi {
  preflight(ref: ProductionRef): Promise<PreflightResult>;
  ensureBrief(ref: ProductionRef): Promise<{ briefId: string; created: boolean }>;
  runCreative(ref: ProductionRef, step: 'lyricist' | 'composer' | 'vocal_director' | 'audio_producer'): Promise<CreativeResult>;
  buildPlan(ref: ProductionRef, audioProducerOutput: unknown): Promise<PlanResult | { refused: string }>;
  readDecision(ref: ProductionRef, kind: 'plan' | 'final'): Promise<DecisionState>;
  markApproved(ref: ProductionRef): Promise<void>;
  beginGeneration(ref: ProductionRef): Promise<{ variants: number }>;
  generateVariant(ref: ProductionRef, variant: number): Promise<VariantResult>;
  beginProcessing(ref: ProductionRef): Promise<{ outputIds: string[] }>;
  processOutput(ref: ProductionRef, outputId: string): Promise<{ masterVersionId: string | null }>;
  beginQualityReview(ref: ProductionRef): Promise<void>;
  runQualityChecks(ref: ProductionRef): Promise<QualityResult>;
  runArtisticAssessment(ref: ProductionRef): Promise<{ recorded: boolean; outcome?: string }>;
  registerProvenance(ref: ProductionRef): Promise<{ recorded: number }>;
  beginRightsReview(ref: ProductionRef): Promise<void>;
  runRightsReview(ref: ProductionRef): Promise<{ outcome: 'pass' | 'concerns' | 'fail' }>;
  beginHumanReview(ref: ProductionRef): Promise<void>;
  registerInCatalogue(ref: ProductionRef): Promise<{ workId: string; recordingId: string } | { refused: string }>;
  completeJob(ref: ProductionRef): Promise<void>;
  needsRevision(ref: ProductionRef, reason: string): Promise<void>;
  failJob(ref: ProductionRef, reason: string): Promise<void>;
  cleanupAfterCancel(ref: ProductionRef): Promise<void>;
}
