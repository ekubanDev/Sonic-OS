/**
 * Pure decisions for provider generation: what a failure means, how much a request may cost at most, and how to shrink
 * a strategy until it fits the job's spending cap. No I/O, so it is unit-tested exhaustively; the activities only apply it.
 */
import type { ProviderErrorClass } from '../providers/music-provider';

/** One retry on the same provider. A failed attempt may still have been charged, so retries are part of the exposure. */
export const MAX_ATTEMPTS_PER_REQUEST = 2;
/** At most one alternate provider is considered (and priced into the plan's maximum exposure). */
export const MAX_FAILOVER_PROVIDERS = 1;

export interface FailureFacts {
  errorClass: ProviderErrorClass;
  retryAfterMs?: number;
  retryable: boolean;
  failoverEligible: boolean;
}

export type AfterFailure =
  | { action: 'retry'; delayMs: number }
  | { action: 'failover' }
  | { action: 'give_up'; reason: string };

export function decideAfterFailure(f: FailureFacts, attemptsMade: number, hasFailover: boolean): AfterFailure {
  if (f.retryable && attemptsMade < MAX_ATTEMPTS_PER_REQUEST) {
    const backoff = Math.min(30_000, 2_000 * 2 ** Math.max(0, attemptsMade - 1));
    return { action: 'retry', delayMs: Math.max(f.retryAfterMs ?? 0, backoff) };
  }
  if (f.failoverEligible && hasFailover) return { action: 'failover' };
  const reason: Record<ProviderErrorClass, string> = {
    retryable: 'The provider kept failing', rate_limited: 'The provider kept rate-limiting', permanent: 'The provider rejected the request',
    authentication: 'The provider rejected our credentials', content_policy: 'The provider\'s content policy refused the request',
    quota_exhausted: 'The provider\'s quota is exhausted', cancelled: 'The request was cancelled', unknown: 'The outcome is unknown',
  };
  return { action: 'give_up', reason: reason[f.errorClass] };
}

export interface ExposureInput {
  variants: number;
  /** Estimated cost of ONE attempt for ONE variant. */
  estimatePerAttempt: number;
  failoverProviders: number;
}

export interface Exposure {
  /** Expected spend if everything works first time. */
  estimatedMicros: number;
  /** What one generation REQUEST may cost, counting its allowed attempts. Reserved before the provider is called. */
  requestMicros: number;
  /** The most the whole plan can cost: every variant, every allowed attempt, on the primary AND a failover provider. */
  maxExposureMicros: number;
}

export function computeExposure(i: ExposureInput): Exposure {
  const requestMicros = i.estimatePerAttempt * MAX_ATTEMPTS_PER_REQUEST;
  return {
    estimatedMicros: i.variants * i.estimatePerAttempt,
    requestMicros,
    maxExposureMicros: i.variants * requestMicros * (1 + Math.min(i.failoverProviders, MAX_FAILOVER_PROVIDERS)),
  };
}

/** Largest number of variants (>= 1) whose maximum exposure fits under the cap, or null if even one does not. A cap of 0 means "no job cap". */
export function fitVariants(wanted: number, estimatePerAttempt: number, failoverProviders: number, capMicros: number): number | null {
  for (let v = wanted; v >= 1; v--) {
    if (capMicros <= 0 || computeExposure({ variants: v, estimatePerAttempt, failoverProviders }).maxExposureMicros <= capMicros) return v;
  }
  return null;
}

/** Deterministic key for one attempt: the same logical attempt always presents the same key to a provider that has idempotency. */
export const attemptKey = (jobId: string, planId: string, variant: number, providerIndex: number, attemptNumber: number): string =>
  `gen:${jobId}:${planId}:v${variant}:p${providerIndex}:a${attemptNumber}`;

export const requestKey = (jobId: string, planId: string, variant: number, providerIndex: number): string =>
  `genreq:${jobId}:${planId}:v${variant}:p${providerIndex}`;
