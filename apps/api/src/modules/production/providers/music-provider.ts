/**
 * Provider-independent music generation port (Module 04).
 *
 * Shaped by what real providers document (see ADR-0015), not by an ideal:
 *  - Some generate SYNCHRONOUSLY (the HTTP response carries the audio) and some via a job to poll. `submit()` may
 *    therefore return a finished state. A caller MUST persist the artifacts in the same step: a synchronous
 *    provider has already charged for output that would be lost if the worker crashed before saving it.
 *  - Most providers expose NO idempotency key, NO cost in the response and NO spend limit. Capabilities say so
 *    explicitly, and the plan's exposure class follows from them (a provider that cannot cap spend is
 *    `unbounded_by_provider` and a human must accept that).
 *  - Nothing here assumes stems, vocals, lyrics input or commercial rights: each is a declared capability, and
 *    `commercialUse` carries a verified-on date and source. `unknown` is a valid, restrictive answer.
 */
export type GenerationKind = 'full_song' | 'instrumental' | 'vocal_take' | 'stem_separation';
export type OutputKind = 'full_mix' | 'instrumental' | 'vocal';
export type VoiceIdentityMode = 'none' | 'generic_voice' | 'persona_voice' | 'cloned_voice';
export type CommercialUse = 'permitted' | 'restricted' | 'prohibited' | 'unknown';

export type ProviderErrorClass = 'retryable' | 'rate_limited' | 'permanent' | 'authentication' | 'content_policy' | 'quota_exhausted' | 'cancelled' | 'unknown';

/** Classified failure. The class decides whether the workflow retries, fails over, or stops. */
export class ProviderError extends Error {
  constructor(message: string, readonly errorClass: ProviderErrorClass, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'ProviderError';
  }
  /** Worth another attempt on the SAME provider. */
  get retryable(): boolean {
    return this.errorClass === 'retryable' || this.errorClass === 'rate_limited';
  }
  /** A different provider could succeed where this one cannot (never for content-policy or auth problems). */
  get failoverEligible(): boolean {
    return this.errorClass === 'retryable' || this.errorClass === 'rate_limited' || this.errorClass === 'quota_exhausted';
  }
}

export interface ModelCapabilities {
  modelKey: string;
  modelVersion?: string;
  kinds: GenerationKind[];
  minDurationSeconds: number;
  maxDurationSeconds: number;
  maxVariantsPerRequest: number;
  supportsLyrics: boolean;
  supportsInstrumentalOnly: boolean;
  supportsVocals: boolean;
  supportsSeed: boolean;
  outputFormats: string[];
}

export interface ProviderCapabilities {
  providerKey: string;
  displayName: string;
  /** TRUE for test doubles. Everything derived from a simulated provider is labelled simulated end to end. */
  simulated: boolean;
  models: ModelCapabilities[];
  /** How a request completes. */
  completion: 'synchronous' | 'polling';
  cancellation: boolean;
  /** 'provider' = the provider deduplicates by a key we send. 'none' = WE must dedupe (attempt records). */
  idempotency: 'provider' | 'none';
  /** 'per_request' = the provider reports what it charged. 'none' = we only have our own estimate. */
  costReporting: 'per_request' | 'none';
  /**
   * Which spend limits the provider ENFORCES. `maxCostEnforced` true means a cap we send is honoured.
   * `parameters` lists the request parameters that bound cost indirectly (duration, variants).
   */
  spendLimit: { maxCostEnforced: boolean; parameters: ('duration' | 'variants' | 'credits')[] };
  /** 'provider_delivered' = separate stem tracks are returned. 'none' = only a mix. */
  stems: 'provider_delivered' | 'none';
  voice: { genericVoices: boolean; personaVoice: boolean; voiceCloning: boolean };
  /** Declared and DATED. Never inferred from marketing text. */
  commercialUse: { declared: CommercialUse; termsUrl?: string; verifiedOn?: string };
  /** What the provider does with prompts and outputs; a failover target must not be weaker. */
  dataHandling: { retention: 'unknown' | 'zero' | 'standard'; trainsOnCustomerData: 'unknown' | 'no' | 'yes' };
  watermark: 'none' | 'inaudible_watermark' | 'unknown';
}

export interface GenerationInput {
  /** Deterministic per attempt (not per retry of the same attempt). Providers with idempotency use it. */
  requestKey: string;
  modelKey: string;
  kind: GenerationKind;
  prompt: string;
  lyrics?: string;
  durationSeconds: number;
  variants: number;
  seed?: number;
  instrumental: boolean;
  outputFormat: string;
  voice: { mode: VoiceIdentityMode };
  /** Spend cap to send where the provider enforces one. null = none requested / not enforceable. */
  maxCostMicros: number | null;
}

export interface Artifact {
  index: number;
  kind: OutputKind;
  mimeType: string;
  filename: string;
  /** Provider-reported values are CLAIMS: they are re-measured and the checksum re-computed by SONIC. */
  reportedDurationMs?: number;
  reportedSha256?: string;
  /** Set only when the provider DELIVERED this file as a separate stem of output `of`. A stereo mix is never a stem. */
  stem?: { of: number; kind: 'vocals' | 'drums' | 'bass' | 'other' | 'instrumental' | 'backing' };
  /** Reads the audio. For synchronous providers the bytes are already in memory. */
  read(): Promise<Buffer>;
}

export interface ProviderUsage {
  /** Present only when the provider reports it. When absent the caller records an ESTIMATE, labelled as one. */
  costMicros?: number;
  units: Record<string, number>;
}

export type JobState =
  | { status: 'queued' | 'running' }
  | { status: 'succeeded'; artifacts: Artifact[]; usage: ProviderUsage }
  | { status: 'failed'; error: ProviderError; usage?: ProviderUsage }
  | { status: 'cancelled'; usage?: ProviderUsage };

export interface SubmitResult {
  providerJobId: string;
  state: JobState;
}

export interface CostEstimate {
  micros: number;
  /** 'price_list' only when the provider's price is configured and verified; otherwise a SONIC estimate. */
  basis: 'price_list' | 'sonic_estimate';
}

export interface MusicProvider {
  readonly key: string;
  capabilities(): Promise<ProviderCapabilities>;
  estimateCost(input: GenerationInput): Promise<CostEstimate>;
  submit(input: GenerationInput): Promise<SubmitResult>;
  /** Polling providers: current state. Must be safe to call repeatedly, including after completion (duplicate callbacks). */
  poll(providerJobId: string): Promise<JobState>;
  /** Best effort. Returns what actually happened. */
  cancel(providerJobId: string): Promise<'cancelled' | 'too_late' | 'unsupported'>;
}

export const MUSIC_PROVIDERS = Symbol('MUSIC_PROVIDERS');

/** Validates a request against a model's declared limits BEFORE any call: a refusal here costs nothing. */
export function validateAgainstCapabilities(input: GenerationInput, caps: ProviderCapabilities): ProviderError | null {
  const m = caps.models.find((x) => x.modelKey === input.modelKey);
  if (!m) return new ProviderError(`Provider ${caps.providerKey} has no model "${input.modelKey}"`, 'permanent');
  if (!m.kinds.includes(input.kind)) return new ProviderError(`Model ${m.modelKey} does not support ${input.kind}`, 'permanent');
  if (input.durationSeconds < m.minDurationSeconds || input.durationSeconds > m.maxDurationSeconds) {
    return new ProviderError(`Duration ${input.durationSeconds}s is outside ${m.minDurationSeconds}-${m.maxDurationSeconds}s`, 'permanent');
  }
  if (input.variants < 1 || input.variants > m.maxVariantsPerRequest) return new ProviderError(`Variants must be 1-${m.maxVariantsPerRequest}`, 'permanent');
  if (input.lyrics && !m.supportsLyrics) return new ProviderError(`Model ${m.modelKey} does not accept lyrics`, 'permanent');
  if (input.instrumental && !m.supportsInstrumentalOnly && !m.kinds.includes('instrumental')) return new ProviderError(`Model ${m.modelKey} cannot be limited to instrumentals`, 'permanent');
  if (!input.instrumental && !m.supportsVocals) return new ProviderError(`Model ${m.modelKey} cannot generate vocals`, 'permanent');
  if (input.seed !== undefined && !m.supportsSeed) return new ProviderError(`Model ${m.modelKey} does not accept a seed`, 'permanent');
  if (!m.outputFormats.includes(input.outputFormat)) return new ProviderError(`Output format ${input.outputFormat} is not offered (${m.outputFormats.join(', ')})`, 'permanent');
  if (input.voice.mode === 'cloned_voice' && !caps.voice.voiceCloning) return new ProviderError('This provider does not offer voice cloning', 'permanent');
  if (input.voice.mode === 'persona_voice' && !caps.voice.personaVoice) return new ProviderError('This provider does not offer persona voices', 'permanent');
  if (input.voice.mode === 'generic_voice' && !caps.voice.genericVoices) return new ProviderError('This provider does not offer generic voices', 'permanent');
  return null;
}
