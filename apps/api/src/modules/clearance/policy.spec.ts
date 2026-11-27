import { ClearanceInput, evaluateClearance, POLICY_VERSION } from './policy';

const clean = (over: Partial<ClearanceInput> = {}): ClearanceInput => ({
  subject: { id: 's1', kind: 'recording', title: 'Song', hasLyrics: false, workLinked: true },
  revision: 3, today: '2026-11-24',
  intended: { uses: ['streaming'], territories: ['WORLD'], from: '2026-12-01', to: null, commercial: true },
  holders: [{ id: 'self', name: 'SONIC Label Ltd', isSelf: true }, { id: 'ext', name: 'Ama Producer', isSelf: false }],
  claims: [{ id: 'c1', rightType: 'recording', holderId: 'self', shareBp: 10000, status: 'verified', territories: ['WORLD'], from: null, to: null }],
  grants: [], agreements: [], consents: [], contributions: [], disputes: [], samples: [], provenance: [], evidenceIds: ['e1'],
  originality: { id: 'o1', stale: false, findingsRequireReview: false }, splits: [], personaRefs: [], ...over,
});
const codes = (i: ClearanceInput) => evaluateClearance(i).findings.map((f) => f.code);
const outcome = (i: ClearanceInput) => evaluateClearance(i).outcome;

describe('clearance policy', () => {
  it('a fully evidenced, self-owned recording is ELIGIBLE — and the explanation says what that does not mean', () => {
    const d = evaluateClearance(clean());
    expect(d).toMatchObject({ outcome: 'ELIGIBLE', policyVersion: POLICY_VERSION, findings: [] });
    expect(d.explanation).toMatch(/not a legal opinion and does not authorise a release/);
  });

  it('is deterministic and does not mutate its input', () => {
    const input = clean({ disputes: [{ id: 'd1', status: 'open', rightType: null, reason: 'x' }] });
    const before = JSON.stringify(input);
    expect(evaluateClearance(input)).toEqual(evaluateClearance(input));
    expect(JSON.stringify(input)).toBe(before);
  });

  it('BLOCK dominates REVIEW, and every finding cites its records', () => {
    const d = evaluateClearance(clean({ disputes: [{ id: 'd1', status: 'open', rightType: null, reason: 'contested' }], evidenceIds: [] }));
    expect(d.outcome).toBe('BLOCKED');
    expect(d.findings.map((f) => f.severity).sort()).toEqual(['BLOCK', 'REVIEW']);
    expect(d.findings.find((f) => f.code === 'open_dispute')?.refs).toEqual(['d1']);
  });

  describe('disputes', () => {
    it.each([['open', 'BLOCKED'], ['under_review', 'BLOCKED'], ['resolved', 'ELIGIBLE'], ['dismissed', 'ELIGIBLE']])('%s → %s', (status, want) =>
      expect(outcome(clean({ disputes: [{ id: 'd', status, rightType: null, reason: 'r' }] }))).toBe(want));
  });

  describe('samples', () => {
    const licence = (over = {}) => ({ id: 'ag1', holderId: 'ext', type: 'sample', from: '2026-01-01', to: null, status: 'active', territories: ['WORLD'], restrictions: {}, ...over });
    it('declared/unlicensed samples block', () => {
      expect(codes(clean({ samples: [{ id: 's', title: 'Break', status: 'declared', agreementId: null }] }))).toContain('unlicensed_sample');
      expect(outcome(clean({ samples: [{ id: 's', title: 'Break', status: 'unlicensed', agreementId: null }] }))).toBe('BLOCKED');
    });
    it('a licensed sample must be active and cover the territories and period', () => {
      const s = [{ id: 's', title: 'Break', status: 'licensed', agreementId: 'ag1' }];
      expect(outcome(clean({ samples: s, agreements: [licence()] }))).toBe('ELIGIBLE');
      expect(codes(clean({ samples: s, agreements: [licence({ status: 'terminated' })] }))).toContain('sample_licence_inactive');
      expect(codes(clean({ samples: s, agreements: [licence({ to: '2027-06-30' })] }))).toContain('sample_licence_scope');
      expect(codes(clean({ samples: s, agreements: [licence({ territories: ['GH'] })] }))).toContain('sample_licence_scope');
    });
    it('withdrawn declarations are ignored', () =>
      expect(outcome(clean({ samples: [{ id: 's', title: 'x', status: 'withdrawn', agreementId: null }] }))).toBe('ELIGIBLE'));
  });

  describe('voice & likeness consent', () => {
    const aiVocal = [{ id: 'k1', holderId: 'ext', role: 'vocalist', mode: 'ai_generated', status: 'active' }];
    const consent = (over = {}) => ({ id: 'cn1', holderId: 'ext', kind: 'voice' as const, status: 'active', validFrom: '2026-01-01', validTo: null, territories: ['WORLD'], aiSynthesis: true, ...over });
    it('an AI-involved voice of a third party needs consent', () => {
      expect(codes(clean({ contributions: aiVocal }))).toContain('consent_missing');
      expect(outcome(clean({ contributions: aiVocal, consents: [consent()], claims: [...clean().claims, { id: 'c2', rightType: 'recording', holderId: 'ext', shareBp: 0, status: 'withdrawn', territories: ['WORLD'], from: null, to: null }], agreements: [{ id: 'a', holderId: 'ext', type: 'feature', from: '2026-01-01', to: null, status: 'active', territories: ['WORLD'], restrictions: {} }] }))).toBe('ELIGIBLE');
    });
    it.each([
      [{ status: 'revoked' }, 'consent_revoked', 'BLOCKED'],
      [{ aiSynthesis: false }, 'consent_scope', 'BLOCKED'],
      [{ validTo: '2027-01-01' }, 'consent_window', 'NEEDS_REVIEW'],
      [{ territories: ['GH'] }, 'consent_window', 'NEEDS_REVIEW'],
    ])('consent %j → %s (%s)', (over, code, want) => {
      const i = clean({ contributions: aiVocal, consents: [consent(over)], agreements: [{ id: 'a', holderId: 'ext', type: 'feature', from: '2026-01-01', to: null, status: 'active', territories: ['WORLD'], restrictions: {} }] });
      expect(codes(i)).toContain(code);
      expect(outcome(i)).toBe(want);
    });
    it('a virtual persona\'s voice/likeness reference without consent blocks', () =>
      expect(codes(clean({ personaRefs: [{ kind: 'vocal', consentId: null }] }))).toContain('consent_missing'));
    it('human-made performances by others do not trigger the AI-consent rule', () =>
      expect(codes(clean({ contributions: [{ id: 'k', holderId: 'ext', role: 'vocalist', mode: 'human', status: 'active' }], agreements: [{ id: 'a', holderId: 'ext', type: 'feature', from: '2026-01-01', to: null, status: 'active', territories: ['WORLD'], restrictions: {} }] }))).not.toContain('consent_missing'));
  });

  describe('AI provider terms (commercial-use permission is not ownership)', () => {
    const prov = (license: object | null) => [{ id: 'p1', provider: 'Acme', model: 'melody', modelVersion: '1', generatedAt: '2026-06-01', simulated: false, license: license === null ? null : { id: 'l1', commercialUse: 'permitted', outputOwnership: 'user', validFrom: '2026-01-01', validTo: null, ...license } }];
    it('no recorded terms → review', () => expect(codes(clean({ provenance: prov(null) }))).toContain('provider_terms_unknown'));
    it('prohibited commercial use → BLOCKED, but not when the intended use is non-commercial', () => {
      expect(codes(clean({ provenance: prov({ commercialUse: 'prohibited' }) }))).toContain('provider_prohibits_commercial_use');
      // a human authorship contribution is recorded, so the AI-authorship caution (1.1.0) does not apply here
      const human = [{ id: 'hc', holderId: 'self', role: 'composer', mode: 'human', status: 'active' }];
      expect(outcome(clean({ provenance: prov({ commercialUse: 'prohibited' }), contributions: human, intended: { ...clean().intended, commercial: false } }))).toBe('ELIGIBLE');
    });
    it('permitted use + unclear ownership is NOT enough: ownership stays unresolved', () => {
      const d = evaluateClearance(clean({ provenance: prov({ commercialUse: 'permitted', outputOwnership: 'unclear' }) }));
      expect(d.outcome).toBe('NEEDS_REVIEW');
      expect(d.findings[0]).toMatchObject({ code: 'output_ownership_unresolved' });
      expect(d.findings[0].message).toMatch(/does not establish copyright ownership/);
    });
    it('provider-owned output blocks; user-owned + permitted passes; terms not in force on the generation date need review', () => {
      expect(codes(clean({ provenance: prov({ outputOwnership: 'provider' }) }))).toContain('provider_owns_output');
      const authored = [{ id: 'hc', holderId: 'self', role: 'composer', mode: 'human', status: 'active' }];   // 1.1.0: AI output also needs recorded human authorship
      expect(outcome(clean({ provenance: prov({}), contributions: authored }))).toBe('ELIGIBLE');
      expect(outcome(clean({ provenance: prov({}) }))).toBe('NEEDS_REVIEW');
      expect(codes(clean({ provenance: prov({ validFrom: '2026-07-01' }) }))).toContain('provider_terms_not_in_force');
      expect(codes(clean({ provenance: prov({ commercialUse: 'restricted' }) }))).toContain('provider_commercial_use_unconfirmed');
    });
  });

  describe('ownership', () => {
    const claim = (over = {}) => ({ id: 'cx', rightType: 'recording' as const, holderId: 'self', shareBp: 10000, status: 'verified', territories: ['WORLD'], from: null, to: null, ...over });
    it('no verified claim → review; partial → review; conflicting or disputed → BLOCKED', () => {
      expect(codes(clean({ claims: [claim({ status: 'asserted' })] }))).toContain('ownership_unverified');
      expect(codes(clean({ claims: [] }))).toContain('ownership_unverified');
      expect(codes(clean({ claims: [claim({ shareBp: 6000 })] }))).toContain('ownership_incomplete');
      expect(outcome(clean({ claims: [claim(), claim({ id: 'c9', holderId: 'ext', status: 'asserted' })] }))).toBe('BLOCKED');
      expect(codes(clean({ claims: [claim(), claim({ id: 'c9', holderId: 'ext', shareBp: 1, status: 'disputed' })] }))).toContain('ownership_conflict');
    });
    it('a claim whose period ends before the intended use does not count', () =>
      expect(codes(clean({ claims: [claim({ to: '2026-06-30' })] }))).toContain('ownership_unverified'));
    it('withdrawn / rejected claims are ignored', () =>
      expect(outcome(clean({ claims: [claim(), claim({ id: 'c8', holderId: 'ext', status: 'rejected' }), claim({ id: 'c7', holderId: 'ext', status: 'withdrawn' })] }))).toBe('ELIGIBLE'));
    it('a work requires composition (and lyrics when it has them)', () => {
      const work = { id: 'w', kind: 'work' as const, title: 'Song', hasLyrics: true, workLinked: false };
      const d = evaluateClearance(clean({ subject: work, claims: [claim({ rightType: 'composition' })] }));
      expect(d.findings.map((f) => `${f.code}:${f.rightType}`)).toEqual(['ownership_unverified:lyrics']);
    });
  });

  describe('inbound grants for third-party rights', () => {
    const ext = { id: 'ce', rightType: 'recording' as const, holderId: 'ext', shareBp: 10000, status: 'verified', territories: ['WORLD'], from: null, to: null };
    const grant = (over = {}) => ({ id: 'g1', rightType: 'recording' as const, licensorId: 'ext', licenseeId: null, usageScope: ['streaming'], territories: ['WORLD'], validFrom: '2026-01-01', validTo: null, exclusive: false, status: 'active', ...over });
    const agreement = { id: 'ag', holderId: 'ext', type: 'master', from: '2026-01-01', to: null, status: 'active', territories: ['WORLD'], restrictions: {} };
    const base = (g: object[]) => clean({ claims: [ext], grants: g as ClearanceInput['grants'], agreements: [agreement] });
    it('external owner with no grant → review', () => expect(codes(base([]))).toContain('grant_missing'));
    it('a covering grant passes', () => expect(outcome(base([grant()]))).toBe('ELIGIBLE'));
    it.each([
      [{ status: 'revoked' }, 'grant_inactive'],
      [{ status: 'expired' }, 'grant_inactive'],
      [{ territories: ['GH', 'NG'] }, 'use_outside_grant'],
      [{ usageScope: ['sync'] }, 'use_outside_grant'],
      [{ validTo: '2027-06-30' }, 'use_outside_grant'],
      [{ validFrom: '2027-01-01' }, 'use_outside_grant'],
    ])('grant %j → %s (BLOCKED)', (over, code) => {
      expect(codes(base([grant(over)]))).toContain(code);
      expect(outcome(base([grant(over)]))).toBe('BLOCKED');
    });
    it('"all" usage and WORLD grants cover anything', () => expect(outcome(base([grant({ usageScope: ['all'] })]))).toBe('ELIGIBLE'));
    it('territory-specific intended use is covered by a matching territory grant', () =>
      expect(outcome({ ...base([grant({ territories: ['GH', 'NG'] })]), intended: { ...clean().intended, territories: ['GH'] } })).toBe('ELIGIBLE'));
  });

  describe('exclusivity and third-party restrictions', () => {
    it('an exclusive grant to another party that overlaps the use blocks', () =>
      expect(codes(clean({ grants: [{ id: 'g', rightType: 'recording', licensorId: 'self', licenseeId: 'ext', usageScope: ['streaming'], territories: ['WORLD'], validFrom: '2026-01-01', validTo: null, exclusive: true, status: 'active' }] }))).toContain('exclusivity_conflict'));
    it('an exclusive grant that ended, or for another use, does not', () => {
      const g = { id: 'g', rightType: 'recording' as const, licensorId: 'self', licenseeId: 'ext', usageScope: ['streaming'], territories: ['WORLD'], validFrom: '2026-01-01', validTo: '2026-06-30', exclusive: true, status: 'active' };
      expect(codes(clean({ grants: [g] }))).not.toContain('exclusivity_conflict');
      expect(codes(clean({ grants: [{ ...g, validTo: null, usageScope: ['sync'] }] }))).not.toContain('exclusivity_conflict');
    });
    it('non-commercial and territory restrictions block commercial/excluded use', () => {
      const ag = (restrictions: Record<string, unknown>) => ({ id: 'a', holderId: 'ext', type: 'feature', from: '2026-01-01', to: null, status: 'active', territories: ['WORLD'], restrictions });
      expect(codes(clean({ agreements: [ag({ noncommercial: true })] }))).toContain('noncommercial_restriction');
      expect(outcome(clean({ agreements: [ag({ noncommercial: true })], intended: { ...clean().intended, commercial: false } }))).toBe('ELIGIBLE');
      expect(codes(clean({ agreements: [ag({ excludedTerritories: ['US'] })] }))).toContain('territory_restriction');
    });
  });

  describe('contributors, evidence, originality, splits', () => {
    it('an external contributor without an agreement or verified claim needs review', () =>
      expect(codes(clean({ contributions: [{ id: 'k', holderId: 'ext', role: 'producer', mode: 'human', status: 'active' }] }))).toContain('contributor_agreement_missing'));
    it('no evidence, never-assessed, stale or flagged originality never pass silently', () => {
      expect(codes(clean({ evidenceIds: [] }))).toEqual(['no_evidence']);
      expect(codes(clean({ originality: null }))).toEqual(['originality_not_assessed']);
      expect(codes(clean({ originality: { id: 'o', stale: true, findingsRequireReview: false } }))).toEqual(['originality_stale']);
      expect(codes(clean({ originality: { id: 'o', stale: false, findingsRequireReview: true } }))).toEqual(['originality_findings']);
    });
    it('co-owned items need an active royalty split covering the period', () => {
      const co = { claims: [{ id: 'a', rightType: 'recording' as const, holderId: 'self', shareBp: 5000, status: 'verified', territories: ['WORLD'], from: null, to: null }, { id: 'b', rightType: 'recording' as const, holderId: 'ext', shareBp: 5000, status: 'verified', territories: ['WORLD'], from: null, to: null }],
        grants: [{ id: 'g', rightType: 'recording' as const, licensorId: 'ext', licenseeId: null, usageScope: ['all'], territories: ['WORLD'], validFrom: '2026-01-01', validTo: null, exclusive: false, status: 'active' }],
        agreements: [{ id: 'ag', holderId: 'ext', type: 'master', from: '2026-01-01', to: null, status: 'active', territories: ['WORLD'], restrictions: {} }] };
      expect(codes(clean(co))).toEqual(['no_active_royalty_split']);
      expect(outcome(clean({ ...co, splits: [{ id: 's', kind: 'master_recording', from: '2026-01-01', to: null, status: 'active' }] }))).toBe('ELIGIBLE');
    });
  });

  describe('policy 1.1.0: simulated output and AI authorship', () => {
    const base = { id: 'p1', provider: 'simulated', model: 'sim-1', modelVersion: '1', generatedAt: '2026-06-01', license: { id: 'l1', commercialUse: 'permitted', outputOwnership: 'user', validFrom: '2026-01-01', validTo: null } };
    const human = [{ id: 'hc', holderId: 'self', role: 'lyricist', mode: 'ai_assisted', status: 'active' }];
    it('is versioned 1.1.0', () => expect(evaluateClearance(clean()).policyVersion).toBe('clearance-policy/1.1.0'));
    it('a SIMULATED output is BLOCKED whatever else is recorded (permitted terms, human authorship, everything)', () => {
      const d = evaluateClearance(clean({ provenance: [{ ...base, simulated: true }], contributions: human }));
      expect(d.outcome).toBe('BLOCKED');
      expect(d.findings.find((f) => f.code === 'simulated_output')).toMatchObject({ severity: 'BLOCK', refs: ['p1'] });
      expect(d.findings.find((f) => f.code === 'simulated_output')!.message).toMatch(/synthetic test audio/);
    });
    it('a real (non-simulated) generation does not trigger it', () => {
      expect(codes(clean({ provenance: [{ ...base, simulated: false }], contributions: human }))).not.toContain('simulated_output');
    });
    it('AI-generated output with no recorded human authorship needs LEGAL REVIEW (jurisdiction-dependent), never an assumed pass', () => {
      const d = evaluateClearance(clean({ provenance: [{ ...base, simulated: false }] }));
      expect(d.outcome).toBe('NEEDS_REVIEW');
      expect(d.findings.find((f) => f.code === 'ai_authorship_uncertain')).toMatchObject({ severity: 'REVIEW', refs: ['p1'] });
      expect(d.findings.find((f) => f.code === 'ai_authorship_uncertain')!.message).toMatch(/jurisdiction/);
    });
    it('human or AI-assisted authorship satisfies it; a brief or a purely AI-generated contribution does not', () => {
      const prov = [{ ...base, simulated: false }];
      expect(codes(clean({ provenance: prov, contributions: [{ id: 'k', holderId: 'self', role: 'composer', mode: 'human', status: 'active' }] }))).not.toContain('ai_authorship_uncertain');
      expect(codes(clean({ provenance: prov, contributions: human }))).not.toContain('ai_authorship_uncertain');
      expect(codes(clean({ provenance: prov, contributions: [{ id: 'k', holderId: 'self', role: 'composer', mode: 'ai_generated', status: 'active' }] }))).toContain('ai_authorship_uncertain');
      expect(codes(clean({ provenance: prov, contributions: [{ id: 'k', holderId: 'self', role: 'other', mode: 'human', status: 'active' }] }))).toContain('ai_authorship_uncertain');   // a brief is direction, not authorship
      expect(codes(clean({ provenance: prov, contributions: [{ id: 'k', holderId: 'self', role: 'composer', mode: 'human', status: 'withdrawn' }] }))).toContain('ai_authorship_uncertain');
    });
    it('items with no AI provenance are unaffected', () => {
      expect(codes(clean())).not.toContain('ai_authorship_uncertain');
    });
  });
});
