import { createHash, randomUUID } from 'node:crypto';
import {
  Artifact, CommercialUse, CostEstimate, GenerationInput, JobState, MusicProvider, ProviderCapabilities, ProviderError, ProviderErrorClass,
  ProviderUsage, SubmitResult, validateAgainstCapabilities,
} from './music-provider';
import { synthWav } from './wav-synth';

export interface FakeProviderOptions {
  key?: string;
  completion?: 'synchronous' | 'polling';
  /** Number of poll() calls that report `running` before success (polling mode). */
  pollsBeforeDone?: number;
  costPerSecondMicros?: number;
  reportsCost?: boolean;
  enforcesCostCap?: boolean;
  stems?: 'none' | 'provider_delivered';
  cancellation?: boolean;
  idempotency?: 'provider' | 'none';
  commercialUse?: CommercialUse;
  retention?: 'unknown' | 'zero' | 'standard';
  trainsOnCustomerData?: 'unknown' | 'no' | 'yes';
  watermark?: 'none' | 'inaudible_watermark' | 'unknown';
  maxDurationSeconds?: number;
  voice?: { genericVoices: boolean; personaVoice: boolean; voiceCloning: boolean };
  /** Samples above full scale, silence etc. for quality-check tests. */
  audio?: { amplitude?: number; leadingSilence?: number; trailingSilence?: number };
}

interface Job {
  input: GenerationInput;
  polls: number;
  state: JobState;
  cancelled: boolean;
}

/**
 * Deterministic SIMULATED music provider. It exists so the whole production workflow can be built and tested without
 * pretending a real provider ran. It never calls a network, its output is synthetic tones labelled as simulated
 * (in `capabilities().simulated`, in the file's own metadata, and in every record derived from it), and it can
 * model the awkward behaviours of real providers: synchronous or polled completion, failures of every class,
 * missing idempotency, missing cost reporting, missing spend caps, duplicate callbacks and late cancellation.
 */
export class FakeMusicProvider implements MusicProvider {
  readonly key: string;
  readonly calls: { op: 'submit' | 'poll' | 'cancel'; requestKey?: string; providerJobId?: string }[] = [];
  private readonly jobs = new Map<string, Job>();
  private readonly byRequestKey = new Map<string, string>();
  private readonly failures: { errorClass: ProviderErrorClass; at: 'submit' | 'job'; message: string }[] = [];
  private readonly opts: Required<Omit<FakeProviderOptions, 'audio' | 'voice'>> & Pick<FakeProviderOptions, 'audio' | 'voice'>;

  constructor(options: FakeProviderOptions = {}) {
    this.opts = {
      key: 'simulated', completion: 'polling', pollsBeforeDone: 1, costPerSecondMicros: 2_000, reportsCost: true, enforcesCostCap: true,
      stems: 'none', cancellation: true, idempotency: 'provider', commercialUse: 'unknown', retention: 'unknown', trainsOnCustomerData: 'unknown',
      watermark: 'none', maxDurationSeconds: 60, ...options,
    };
    this.key = this.opts.key;
  }

  /** Test hook: change behaviour between tests. */
  configure(options: Partial<FakeProviderOptions>): void {
    Object.assign(this.opts, options);
  }

  /** Test hook: forget jobs, calls and queued failures, and restore defaults. */
  reset(): void {
    this.jobs.clear();
    this.byRequestKey.clear();
    this.failures.length = 0;
    this.calls.length = 0;
    Object.assign(this.opts, { completion: 'polling', pollsBeforeDone: 1, costPerSecondMicros: 2_000, reportsCost: true, enforcesCostCap: true, stems: 'none', cancellation: true, idempotency: 'provider', commercialUse: 'unknown', maxDurationSeconds: 60 });
  }

  /** Queue a failure for the next submit (`at: 'submit'`) or for the next job's completion (`at: 'job'`). */
  failNext(errorClass: ProviderErrorClass, at: 'submit' | 'job' = 'submit', message = `injected ${errorClass} failure`): void {
    this.failures.push({ errorClass, at, message });
  }

  async capabilities(): Promise<ProviderCapabilities> {
    const o = this.opts;
    return {
      providerKey: this.key,
      displayName: 'Simulated provider (synthetic audio, not real generation)',
      simulated: true,
      models: [{
        modelKey: 'sim-1', modelVersion: '1', kinds: ['full_song', 'instrumental'], minDurationSeconds: 3, maxDurationSeconds: o.maxDurationSeconds,
        maxVariantsPerRequest: 4, supportsLyrics: true, supportsInstrumentalOnly: true, supportsVocals: true, supportsSeed: true, outputFormats: ['wav'],
      }],
      completion: o.completion,
      cancellation: o.cancellation,
      idempotency: o.idempotency,
      costReporting: o.reportsCost ? 'per_request' : 'none',
      spendLimit: { maxCostEnforced: o.enforcesCostCap, parameters: ['duration', 'variants'] },
      stems: o.stems,
      voice: o.voice ?? { genericVoices: true, personaVoice: false, voiceCloning: false },
      commercialUse: { declared: o.commercialUse, termsUrl: 'n/a (simulated)', verifiedOn: undefined },
      dataHandling: { retention: o.retention, trainsOnCustomerData: o.trainsOnCustomerData },
      watermark: o.watermark,
    };
  }

  async estimateCost(input: GenerationInput): Promise<CostEstimate> {
    return { micros: Math.round(input.durationSeconds * input.variants * this.opts.costPerSecondMicros), basis: this.opts.reportsCost ? 'price_list' : 'sonic_estimate' };
  }

  async submit(input: GenerationInput): Promise<SubmitResult> {
    this.calls.push({ op: 'submit', requestKey: input.requestKey });
    const invalid = validateAgainstCapabilities(input, await this.capabilities());
    if (invalid) throw invalid;
    const fail = this.failures.findIndex((f) => f.at === 'submit');
    if (fail >= 0) {
      const f = this.failures.splice(fail, 1)[0];
      throw new ProviderError(f.message, f.errorClass, f.errorClass === 'rate_limited' ? 1000 : undefined);
    }
    // Idempotency: a provider that supports it returns the SAME job for the same key (no second charge).
    const existing = this.opts.idempotency === 'provider' ? this.byRequestKey.get(input.requestKey) : undefined;
    if (existing) return { providerJobId: existing, state: this.stateOf(existing) };

    const id = this.opts.idempotency === 'provider' ? `sim_${createHash('sha256').update(input.requestKey).digest('hex').slice(0, 16)}` : `sim_${randomUUID()}`;
    const job: Job = { input, polls: 0, cancelled: false, state: { status: 'queued' } };
    this.jobs.set(id, job);
    this.byRequestKey.set(input.requestKey, id);
    if (this.opts.completion === 'synchronous') job.state = this.finish(job);
    return { providerJobId: id, state: job.state };
  }

  async poll(providerJobId: string): Promise<JobState> {
    this.calls.push({ op: 'poll', providerJobId });
    const job = this.jobs.get(providerJobId);
    if (!job) throw new ProviderError(`Unknown job ${providerJobId}`, 'permanent');
    if (job.state.status === 'queued' || job.state.status === 'running') {
      job.polls++;
      job.state = job.polls > this.opts.pollsBeforeDone ? this.finish(job) : { status: 'running' };
    }
    return this.stateOf(providerJobId);   // after completion this keeps returning the same terminal state (duplicate callbacks)
  }

  async cancel(providerJobId: string): Promise<'cancelled' | 'too_late' | 'unsupported'> {
    this.calls.push({ op: 'cancel', providerJobId });
    if (!this.opts.cancellation) return 'unsupported';
    const job = this.jobs.get(providerJobId);
    if (!job) return 'too_late';
    if (job.state.status === 'queued' || job.state.status === 'running') {
      job.cancelled = true;
      job.state = { status: 'cancelled', usage: { units: { seconds: 0 } } };
      return 'cancelled';
    }
    return 'too_late';
  }

  private stateOf(id: string): JobState {
    return this.jobs.get(id)!.state;
  }

  private finish(job: Job): JobState {
    const f = this.failures.findIndex((x) => x.at === 'job');
    if (f >= 0) {
      const x = this.failures.splice(f, 1)[0];
      // A failed attempt may still have been charged (real providers bill some failures); model that when costs are reported.
      return { status: 'failed', error: new ProviderError(x.message, x.errorClass), usage: this.opts.reportsCost ? { costMicros: 0, units: { seconds: 0 } } : undefined };
    }
    const input = job.input;
    let seconds = input.durationSeconds;
    if (input.maxCostMicros !== null && this.opts.enforcesCostCap) {
      const affordable = Math.floor(input.maxCostMicros / (this.opts.costPerSecondMicros * input.variants));
      if (affordable < 3) return { status: 'failed', error: new ProviderError('The spend cap is below the minimum clip cost', 'quota_exhausted') };
      seconds = Math.min(seconds, affordable);          // the provider honours the cap by shortening, as a real capped API might
    }
    const artifacts: Artifact[] = [];
    for (let v = 0; v < input.variants; v++) {
      const seed = `${input.prompt}|${input.seed ?? 0}|${v}|${input.modelKey}`;
      const mixBytes = synthWav({ seedText: seed, seconds, voices: input.instrumental ? 'instrumental' : 'full', ...this.opts.audio });
      artifacts.push({
        index: v, kind: input.instrumental ? 'instrumental' : 'full_mix', mimeType: 'audio/wav', filename: `simulated-${v}.wav`,
        reportedSha256: createHash('sha256').update(mixBytes).digest('hex'), read: async () => mixBytes,
      });
      if (this.opts.stems === 'provider_delivered') {
        for (const [kind, voices] of [['vocals', 'vocal'], ['instrumental', 'instrumental']] as const) {
          if (kind === 'vocals' && input.instrumental) continue;
          const stemBytes = synthWav({ seedText: seed, seconds, voices, ...this.opts.audio });
          artifacts.push({ index: artifacts.length, kind: kind === 'vocals' ? 'vocal' : 'instrumental', mimeType: 'audio/wav', filename: `simulated-${v}-${kind}.wav`, stem: { of: v, kind }, read: async () => stemBytes });
        }
      }
    }
    const usage: ProviderUsage = { units: { seconds: seconds * input.variants, variants: input.variants } };
    if (this.opts.reportsCost) usage.costMicros = Math.round(seconds * input.variants * this.opts.costPerSecondMicros);
    return { status: 'succeeded', artifacts, usage };
  }
}
