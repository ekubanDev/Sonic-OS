import { CommercialUse, MusicProvider, ProviderCapabilities } from './music-provider';

export interface FailoverNeeds {
  /** Capabilities of the provider the plan was approved for. */
  primary: ProviderCapabilities;
  modelKey?: string;
}

const COMMERCIAL_RANK: Record<CommercialUse, number> = { prohibited: 0, unknown: 1, restricted: 2, permitted: 3 };
const RETENTION_RANK = { unknown: 0, standard: 1, zero: 2 } as const;
const TRAINING_RANK = { yes: 0, unknown: 1, no: 2 } as const;
const WATERMARK_RANK = { unknown: 0, none: 1, inaudible_watermark: 2 } as const;

/**
 * A candidate may replace the primary ONLY if it is at least as good on every rights, privacy and technical
 * dimension the plan was approved under. Anything it cannot prove (`unknown`) counts as weaker.
 * Returns the list of reasons it does NOT qualify (empty = acceptable).
 */
export function failoverShortfalls(primary: ProviderCapabilities, candidate: ProviderCapabilities): string[] {
  const out: string[] = [];
  if (candidate.simulated !== primary.simulated) out.push('real and simulated providers cannot substitute for each other');
  if (COMMERCIAL_RANK[candidate.commercialUse.declared] < COMMERCIAL_RANK[primary.commercialUse.declared]) out.push('commercial-use terms are weaker');
  if (RETENTION_RANK[candidate.dataHandling.retention] < RETENTION_RANK[primary.dataHandling.retention]) out.push('data retention is weaker');
  if (TRAINING_RANK[candidate.dataHandling.trainsOnCustomerData] < TRAINING_RANK[primary.dataHandling.trainsOnCustomerData]) out.push('customer-data training terms are weaker');
  if (WATERMARK_RANK[candidate.watermark] < WATERMARK_RANK[primary.watermark]) out.push('watermarking is weaker');
  // Spend: a plan approved as bounded must not silently move to a provider that cannot cap spend.
  if (primary.spendLimit.maxCostEnforced && !candidate.spendLimit.maxCostEnforced) out.push('it cannot enforce a spend cap');
  if (primary.stems === 'provider_delivered' && candidate.stems !== 'provider_delivered') out.push('it does not deliver stems');
  for (const k of ['genericVoices', 'personaVoice', 'voiceCloning'] as const) {
    if (primary.voice[k] && !candidate.voice[k]) out.push(`it lacks ${k}`);
  }
  return out;
}

/** Holds the configured providers. Lookup is by key; a key that is not registered is an error, never a default. */
export class ProviderRegistry {
  private readonly byKey = new Map<string, MusicProvider>();

  constructor(providers: MusicProvider[]) {
    for (const p of providers) {
      if (this.byKey.has(p.key)) throw new Error(`Duplicate music provider "${p.key}"`);
      this.byKey.set(p.key, p);
    }
  }

  keys(): string[] {
    return [...this.byKey.keys()];
  }

  get(key: string): MusicProvider {
    const p = this.byKey.get(key);
    if (!p) throw new Error(`Music provider "${key}" is not configured`);
    return p;
  }

  /** Providers (other than the primary) that satisfy the same rights, privacy and technical requirements. */
  async eligibleFailovers(primaryKey: string, allowed: string[]): Promise<{ provider: MusicProvider; caps: ProviderCapabilities }[]> {
    const primary = await this.get(primaryKey).capabilities();
    const result: { provider: MusicProvider; caps: ProviderCapabilities }[] = [];
    for (const key of allowed) {
      if (key === primaryKey || !this.byKey.has(key)) continue;
      const provider = this.get(key);
      const caps = await provider.capabilities();
      if (failoverShortfalls(primary, caps).length === 0) result.push({ provider, caps });
    }
    return result;
  }
}
