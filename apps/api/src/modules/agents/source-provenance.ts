/**
 * Source-provenance guard: the difference between "the model said so" and "a
 * verified source said so" must survive into every output.
 *
 * Agents declare dataProvenance.source:
 *   model_knowledge  generated from the model's training data. NOT verified against
 *                    any live or authoritative source (the default and the honest answer
 *                    when no research tool exists).
 *   internal_tools   used data returned by SONIC tools (the workspace's own records).
 *   mixed            both.
 *
 * A claim is only believed when the platform can back it:
 *  - internal_tools / mixed need at least one SUCCESSFUL SONIC tool call in that task;
 *  - an aggregated report can never claim more than its weakest input. An input with no
 *    provenance field (e.g. the A&R Director) counts as model_knowledge.
 * SONIC has no web/search tool yet, so no output can legitimately claim externally
 * verified research; there is deliberately no such value. When one is added it must come
 * with a tool whose results carry citations the platform can check.
 *
 * Violations make the output invalid (one repair attempt, then the task fails).
 */
export type ProvenanceSource = 'model_knowledge' | 'internal_tools' | 'mixed';
const RANK: Record<string, number> = { model_knowledge: 0, mixed: 1, internal_tools: 2 };

export interface ProvenanceContext {
  succeededToolCalls: number;
  /** For aggregated reports: the provenance of each input (undefined = the input declared none). */
  upstreamSources: (string | undefined)[] | null;
}

export function provenanceViolations(output: unknown, ctx: ProvenanceContext): string[] {
  const declared = (output as { dataProvenance?: { source?: string } } | null)?.dataProvenance?.source;
  if (declared === undefined) return [];
  const errors: string[] = [];
  if (!(declared in RANK)) return [`dataProvenance.source "${declared}" is not recognised`];
  if ((declared === 'internal_tools' || declared === 'mixed') && ctx.succeededToolCalls === 0) {
    errors.push(`dataProvenance.source is "${declared}" but no SONIC tool call succeeded; declare "model_knowledge" unless you used tool data`);
  }
  if (ctx.upstreamSources) {
    const weakest = Math.min(...ctx.upstreamSources.map((s) => (s && s in RANK ? RANK[s] : 0)), ...(ctx.upstreamSources.length ? [] : [0]));
    if (RANK[declared] > weakest) {
      errors.push(`dataProvenance.source "${declared}" is stronger than the weakest input provenance; a report cannot claim more than its inputs (use "${Object.keys(RANK).find((k) => RANK[k] === weakest)}")`);
    }
  }
  return errors;
}

export const PROVENANCE_LABEL: Record<string, string> = {
  model_knowledge: 'Model knowledge — not verified against live or authoritative sources',
  internal_tools: 'Workspace records retrieved by SONIC tools',
  mixed: 'Model knowledge combined with workspace records',
};
