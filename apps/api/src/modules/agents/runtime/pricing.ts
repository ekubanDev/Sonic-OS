import type { TokenUsage } from './agent-runtime';

/**
 * Converts token usage to cost in micro-dollars.
 *
 * Hermes reports tokens and the serving provider/model but not cost, so
 * SONIC prices usage itself. Rates are USD per 1M tokens, which is
 * numerically equal to micro-dollars per token.
 *
 * Rates come from MODEL_PRICING_JSON (operator-maintained, keyed
 * "provider/model" or "model"). Unknown models use a deliberately
 * conservative fallback so budgets err on the side of over-counting; the
 * pricing_source column records which rate was applied.
 */
export interface ModelRate {
  inputPerMTok: number;
  outputPerMTok: number;
  cacheReadPerMTok?: number;
  cacheWritePerMTok?: number;
}

export interface PricingTable {
  rates: Record<string, ModelRate>;
  fallback: ModelRate;
}

export function parsePricing(json: string | undefined, fallback: ModelRate): PricingTable {
  if (!json) return { rates: {}, fallback };
  const parsed = JSON.parse(json) as Record<string, ModelRate>;
  for (const [k, r] of Object.entries(parsed)) {
    if (!(r.inputPerMTok >= 0 && r.outputPerMTok >= 0)) throw new Error(`Invalid pricing for ${k}`);
  }
  return { rates: parsed, fallback };
}

export function priceUsage(
  table: PricingTable,
  usage: TokenUsage,
  served: { provider?: string; model?: string } | undefined,
): { costMicros: number; source: string } {
  const keys = served?.model ? [`${served.provider ?? ''}/${served.model}`, served.model] : [];
  const hit = keys.find((k) => table.rates[k]);
  const rate = hit ? table.rates[hit] : table.fallback;
  const cost =
    usage.inputTokens * rate.inputPerMTok +
    usage.outputTokens * rate.outputPerMTok +
    usage.cacheReadTokens * (rate.cacheReadPerMTok ?? rate.inputPerMTok) +
    usage.cacheWriteTokens * (rate.cacheWritePerMTok ?? rate.inputPerMTok);
  return { costMicros: Math.ceil(cost), source: hit ? `configured:${hit}` : 'fallback' };
}
