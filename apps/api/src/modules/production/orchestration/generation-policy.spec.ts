import { attemptKey, computeExposure, decideAfterFailure, fitVariants, MAX_ATTEMPTS_PER_REQUEST, requestKey } from './generation-policy';
import { ProviderError } from '../providers/music-provider';

const facts = (cls: ConstructorParameters<typeof ProviderError>[1], retryAfterMs?: number) => {
  const e = new ProviderError('x', cls, retryAfterMs);
  return { errorClass: e.errorClass, retryAfterMs: e.retryAfterMs, retryable: e.retryable, failoverEligible: e.failoverEligible };
};

describe('generation policy', () => {
  describe('what to do after a failure', () => {
    it('retries a retryable failure once, with backoff, respecting the provider\'s retry-after', () => {
      expect(decideAfterFailure(facts('retryable'), 1, false)).toEqual({ action: 'retry', delayMs: 2_000 });
      expect(decideAfterFailure(facts('rate_limited', 9_000), 1, false)).toEqual({ action: 'retry', delayMs: 9_000 });
    });
    it('stops retrying after the allowed attempts, then fails over if an eligible provider exists, else gives up', () => {
      expect(decideAfterFailure(facts('retryable'), MAX_ATTEMPTS_PER_REQUEST, true)).toEqual({ action: 'failover' });
      expect(decideAfterFailure(facts('retryable'), MAX_ATTEMPTS_PER_REQUEST, false)).toMatchObject({ action: 'give_up' });
    });
    it('fails over immediately when the provider is out of quota (a retry would not help)', () => {
      expect(decideAfterFailure(facts('quota_exhausted'), 1, true)).toEqual({ action: 'failover' });
      expect(decideAfterFailure(facts('quota_exhausted'), 1, false)).toMatchObject({ action: 'give_up', reason: expect.stringMatching(/quota/) });
    });
    it('NEVER fails over or retries a refusal that another provider would repeat or abuse: content policy, authentication, permanent, unknown', () => {
      for (const cls of ['content_policy', 'authentication', 'permanent', 'unknown', 'cancelled'] as const) {
        expect(decideAfterFailure(facts(cls), 1, true)).toMatchObject({ action: 'give_up' });
      }
    });
    it('caps the backoff', () => {
      expect(decideAfterFailure({ ...facts('retryable'), retryable: true }, 1, false)).toMatchObject({ delayMs: 2_000 });
    });
  });

  describe('exposure', () => {
    it('reserves a request at its allowed attempts and prices the failover provider into the maximum', () => {
      expect(computeExposure({ variants: 2, estimatePerAttempt: 10_000, failoverProviders: 0 })).toEqual({ estimatedMicros: 20_000, requestMicros: 20_000, maxExposureMicros: 40_000 });
      expect(computeExposure({ variants: 2, estimatePerAttempt: 10_000, failoverProviders: 1 })).toEqual({ estimatedMicros: 20_000, requestMicros: 20_000, maxExposureMicros: 80_000 });
      expect(computeExposure({ variants: 2, estimatePerAttempt: 10_000, failoverProviders: 5 }).maxExposureMicros).toBe(80_000);   // at most one failover is ever used
    });
    it('shrinks the number of variants until the maximum exposure fits the job\'s cap, or reports that nothing fits', () => {
      expect(fitVariants(4, 10_000, 0, 1_000_000)).toBe(4);
      expect(fitVariants(4, 10_000, 0, 100_000)).toBe(4);          // 4 variants x 2 attempts x 10k = 80k fits
      expect(fitVariants(4, 10_000, 0, 60_000)).toBe(3);          // 3 variants x 2 attempts x 10k = 60k
      expect(fitVariants(4, 10_000, 1, 60_000)).toBe(1);          // with a failover, 1 variant = 40k, 2 = 80k
      expect(fitVariants(4, 10_000, 1, 30_000)).toBeNull();
      expect(fitVariants(3, 10_000, 1, 0)).toBe(3);               // a cap of 0 means "no job cap"
    });
  });

  it('keys are deterministic per logical attempt (a provider with idempotency dedupes on them)', () => {
    expect(attemptKey('j', 'p', 1, 0, 2)).toBe('gen:j:p:v1:p0:a2');
    expect(attemptKey('j', 'p', 1, 0, 2)).toBe(attemptKey('j', 'p', 1, 0, 2));
    expect(attemptKey('j', 'p', 1, 0, 1)).not.toBe(attemptKey('j', 'p', 1, 0, 2));
    expect(requestKey('j', 'p', 1, 1)).toBe('genreq:j:p:v1:p1');
  });
});
