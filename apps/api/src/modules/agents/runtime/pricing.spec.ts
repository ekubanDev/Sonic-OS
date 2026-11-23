import { parsePricing, priceUsage } from './pricing';

const usage = { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, cacheWriteTokens: 0 };
const table = parsePricing(JSON.stringify({ 'anthropic/claude-x': { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3 } }), { inputPerMTok: 10, outputPerMTok: 40 });

describe('pricing', () => {
  it('prices configured models in micro-dollars (USD/MTok == µ$/token)', () => {
    expect(priceUsage(table, usage, { provider: 'anthropic', model: 'claude-x' })).toEqual({ costMicros: 4_500_000, source: 'configured:anthropic/claude-x' });
  });
  it('prices cache reads at their own rate', () => {
    expect(priceUsage(table, { ...usage, inputTokens: 0, outputTokens: 0, cacheReadTokens: 1_000_000 }, { provider: 'anthropic', model: 'claude-x' }).costMicros).toBe(300_000);
  });
  it('uses the conservative fallback for unknown models and says so', () => {
    expect(priceUsage(table, usage, { provider: 'x', model: 'unknown' })).toEqual({ costMicros: 14_000_000, source: 'fallback' });
  });
  it('rejects malformed pricing configuration', () => {
    expect(() => parsePricing('{"m":{"inputPerMTok":-1,"outputPerMTok":1}}', { inputPerMTok: 1, outputPerMTok: 1 })).toThrow(/Invalid pricing/);
  });
});
