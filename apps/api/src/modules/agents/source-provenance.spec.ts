import { provenanceViolations } from './source-provenance';

const out = (source: string) => ({ dataProvenance: { source, limitations: 'x' } });
const none = { succeededToolCalls: 0, upstreamSources: null };

describe('source provenance guard', () => {
  it('model_knowledge is always acceptable — it is the honest default', () => expect(provenanceViolations(out('model_knowledge'), none)).toEqual([]));
  it('outputs without a provenance field are not judged', () => expect(provenanceViolations({ summary: 'x' }, none)).toEqual([]));
  it.each(['internal_tools', 'mixed'])('%s requires a successful SONIC tool call', (source) => {
    expect(provenanceViolations(out(source), none)[0]).toMatch(/no SONIC tool call succeeded/);
    expect(provenanceViolations(out(source), { succeededToolCalls: 1, upstreamSources: null })).toEqual([]);
  });
  it('a value that is not a recognised source (e.g. an invented "verified_sources") is rejected', () =>
    expect(provenanceViolations(out('verified_sources'), { succeededToolCalls: 9, upstreamSources: null })[0]).toMatch(/not recognised/));
  describe('aggregated reports cannot claim more than their weakest input', () => {
    it('any model-knowledge (or provenance-less) input caps the report at model_knowledge', () => {
      expect(provenanceViolations(out('mixed'), { succeededToolCalls: 1, upstreamSources: ['internal_tools', 'model_knowledge'] })[0]).toMatch(/stronger than the weakest input/);
      expect(provenanceViolations(out('mixed'), { succeededToolCalls: 1, upstreamSources: ['internal_tools', undefined] })[0]).toMatch(/weakest input/);
      expect(provenanceViolations(out('model_knowledge'), { succeededToolCalls: 0, upstreamSources: ['model_knowledge', undefined] })).toEqual([]);
    });
    it('a report over stronger inputs may declare up to their weakest level', () => {
      expect(provenanceViolations(out('mixed'), { succeededToolCalls: 1, upstreamSources: ['mixed', 'internal_tools'] })).toEqual([]);
      expect(provenanceViolations(out('internal_tools'), { succeededToolCalls: 1, upstreamSources: ['mixed', 'internal_tools'] })[0]).toMatch(/weakest input/);
    });
  });
});
