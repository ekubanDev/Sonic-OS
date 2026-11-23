import {
  AnalysisData, audioFingerprintCheck, consentRequirementCheck, duplicateAssetCheck, exactHashCheck, lyricsSimilarityCheck, metadataConsistencyCheck,
  runAnalysers, sampleDeclarationCheck, summarise,
} from './analysers';
import { compareTexts, lyricFinding, tokenize } from './text-similarity';

const base = (over: Partial<AnalysisData> = {}): AnalysisData => ({
  subject: { id: 's', kind: 'recording', title: 'Song' }, assetVersions: [], duplicateHashes: [], titleDuplicates: [], lyrics: null, lyricCorpora: [],
  audioCorpora: [], provenance: [], contributions: [], claims: [], samples: [], artist: null, personaReferences: [], today: '2026-11-24', ...over,
});
const LYRICS = 'sun rises over the harbour while the drums keep calling us home and the guitar sings of every road we walked together tonight';
const file = { id: 'v1', assetId: 'a1', assetName: 'master.wav', sha256: 'aa'.repeat(32), sizeBytes: 100 };

describe('text similarity', () => {
  it('tokenizes ignoring case, accents and punctuation', () => expect(tokenize("Sòlá, WAKE the sun!")).toEqual(['sola', 'wake', 'the', 'sun']));
  it('identical text scores 1; unrelated text scores ~0', () => {
    expect(compareTexts(LYRICS, LYRICS).score).toBe(1);
    expect(compareTexts(LYRICS, 'completely different words about tractors and farming in the valley during a long cold winter season').score).toBeLessThan(0.1);
  });
  it('detects a copied passage inside a much longer text via containment (Jaccard alone would miss it)', () => {
    const longer = `${LYRICS} ${Array.from({ length: 150 }, (_, i) => `unrelated${i}`).join(' ')}`;
    const s = compareTexts(LYRICS, longer);
    expect(s.jaccard).toBeLessThan(0.3);
    expect(s.containmentOfA).toBeGreaterThanOrEqual(0.95);
    expect(lyricFinding(s.score)).toBe('high_similarity');
  });
  it('light edits stay similar; texts under the minimum length are not judged', () => {
    expect(compareTexts(LYRICS, LYRICS.replace('harbour', 'river').replace('tonight', 'again')).score).toBeGreaterThan(0.6);
    expect(compareTexts('too short', 'too short').tooShort).toBe(true);
  });
});

describe('originality analysers', () => {
  it('exact hash: byte-identical file under another item is a match; otherwise only "no match in corpus" (never "original")', () => {
    const dup = exactHashCheck(base({ assetVersions: [file], duplicateHashes: [{ sha256: file.sha256, assetId: 'a9', assetName: 'copy.wav', versionId: 'v9' }] }))[0];
    expect(dup).toMatchObject({ finding: 'match_found', score: 1 });
    const none = exactHashCheck(base({ assetVersions: [file] }))[0];
    expect(none.finding).toBe('no_match_found_in_corpus');
    expect(none.summary).toMatch(/does not detect re-encoded/);
    expect(exactHashCheck(base())[0].finding).toBe('not_run');
  });

  it('duplicate detection flags same-title items and repeated uploads', () => {
    expect(duplicateAssetCheck(base({ titleDuplicates: [{ kind: 'recording', id: 'r2', title: 'Song' }] }))[0].finding).toBe('match_found');
    expect(duplicateAssetCheck(base({ assetVersions: [file, { ...file, id: 'v2' }] }))[0].finding).toBe('match_found');
    expect(duplicateAssetCheck(base())[0].finding).toBe('no_match_found_in_corpus');
  });

  describe('audio fingerprinting never claims to search what it cannot', () => {
    it('is not_run without an authorised corpus, and without a plug-in', async () => {
      const noCorpus = (await audioFingerprintCheck(base({ assetVersions: [file] })))[0];
      expect(noCorpus.finding).toBe('not_run');
      expect(noCorpus.summary).toMatch(/does not search third-party catalogues/);
      const noPlugin = (await audioFingerprintCheck(base({ assetVersions: [file], audioCorpora: [{ id: 'c1', name: 'Licensed library' }] })))[0];
      expect(noPlugin).toMatchObject({ finding: 'not_run', summary: expect.stringMatching(/no audio-fingerprint analyser/) });
    });
    it('with a corpus and a plug-in it records method version, corpus and score', async () => {
      const provider = { name: 'acme-fp', version: '2.1', match: async () => [{ entryKey: 'k', title: 'Ref track', score: 0.91 }] };
      const r = (await audioFingerprintCheck(base({ assetVersions: [file], audioCorpora: [{ id: 'c1', name: 'Licensed library' }] }), provider))[0];
      expect(r).toMatchObject({ finding: 'high_similarity', score: 0.91, methodVersion: 'acme-fp/2.1', corpusId: 'c1', corpusLabel: 'Licensed library' });
    });
  });

  describe('lyrics', () => {
    const corpus = (text: string) => [{ corpusId: null, label: "This workspace's catalogue", entries: [{ key: 'w2', title: 'Other Song', text }] }];
    it('flags similar lyrics with the closest title and honest limits', () => {
      const r = lyricsSimilarityCheck(base({ lyrics: LYRICS, lyricCorpora: corpus(LYRICS.replace('harbour', 'river')) }))[0];
      expect(['high_similarity', 'moderate_similarity']).toContain(r.finding);
      expect(r.details.closest).toMatchObject({ title: 'Other Song' });
      expect(String(r.details.limits)).toMatch(/not paraphrase, translation, melody/);
    });
    it('a low score is reported as "no match found in this corpus" and explicitly not as proof of originality', () => {
      const r = lyricsSimilarityCheck(base({ lyrics: LYRICS, lyricCorpora: corpus('totally unrelated verses about fishing boats and early morning fog rolling in across the quiet northern bay') }))[0];
      expect(r.finding).toBe('no_match_found_in_corpus');
      expect(r.summary).toMatch(/not proof the lyrics are original/);
      expect(r.corpusLabel).toMatch(/1 text/);
    });
    it('missing, too-short or corpus-less lyrics are not_run / inconclusive, never a pass', () => {
      expect(lyricsSimilarityCheck(base())[0].finding).toBe('not_run');
      expect(lyricsSimilarityCheck(base({ lyrics: 'la la la' }))[0].finding).toBe('inconclusive');
      expect(lyricsSimilarityCheck(base({ lyrics: LYRICS }))[0].finding).toBe('not_run');
    });
  });

  describe('metadata & provenance consistency', () => {
    const issues = (d: Partial<AnalysisData>) => (metadataConsistencyCheck(base(d))[0].details.issues as { code: string }[]).map((i) => i.code);
    it('catches AI provenance contradicting human-only contributions', () =>
      expect(issues({ contributions: [{ role: 'composer', creationMode: 'human' }], provenance: [{ provider: 'p', model: 'm', modelVersion: '1', licenseKnown: true, commercialUse: 'permitted', outputOwnership: 'user' }], claims: [{ rightType: 'recording', status: 'verified', shareBp: 10000, holderId: 'h' }] }))
        .toContain('ai_provenance_but_human_only_contributions'));
    it('treats commercial-use permission and ownership as separate questions', () => {
      const codes = issues({ provenance: [{ provider: 'p', model: 'm', modelVersion: '1', licenseKnown: true, commercialUse: 'permitted', outputOwnership: 'unclear' }], claims: [{ rightType: 'recording', status: 'verified', shareBp: 10000, holderId: 'h' }] });
      expect(codes).toContain('model_output_ownership_unresolved');
      expect(codes).not.toContain('model_licence_not_commercial');
    });
    it('flags missing licence terms, non-commercial licences, incomplete verified ownership and conflicting claims', () => {
      expect(issues({ provenance: [{ provider: 'p', model: 'm', modelVersion: '1', licenseKnown: false, commercialUse: null, outputOwnership: null }], contributions: [{ role: 'x', creationMode: 'ai_generated' }] })).toContain('provenance_without_model_licence');
      expect(issues({ provenance: [{ provider: 'p', model: 'm', modelVersion: '1', licenseKnown: true, commercialUse: 'prohibited', outputOwnership: 'user' }], contributions: [{ role: 'x', creationMode: 'ai_generated' }] })).toContain('model_licence_not_commercial');
      expect(issues({ claims: [{ rightType: 'recording', status: 'verified', shareBp: 6000, holderId: 'h' }] })).toContain('verified_ownership_incomplete');
      expect(issues({ claims: [{ rightType: 'recording', status: 'asserted', shareBp: 10000, holderId: 'a' }, { rightType: 'recording', status: 'asserted', shareBp: 10000, holderId: 'b' }] })).toContain('asserted_claims_exceed_100');
      expect(issues({})).toContain('no_ownership_information');
    });
    it('reports ok only when nothing is inconsistent, and says that is not a finding of ownership', () => {
      const r = metadataConsistencyCheck(base({ claims: [{ rightType: 'recording', status: 'verified', shareBp: 10000, holderId: 'h' }], contributions: [{ role: 'producer', creationMode: 'human' }] }))[0];
      expect(r.finding).toBe('ok');
      expect(r.summary).toMatch(/does not establish ownership/);
    });
  });

  it('sample declarations: unlicensed samples are unmet requirements; no declarations says only what was declared', () => {
    expect(sampleDeclarationCheck(base({ samples: [{ id: 's1', kind: 'sample', title: 'Break', status: 'declared' }] }))[0].finding).toBe('requirement_unmet');
    expect(sampleDeclarationCheck(base({ samples: [{ id: 's1', kind: 'sample', title: 'Break', status: 'licensed' }] }))[0].finding).toBe('ok');
    expect(sampleDeclarationCheck(base({ samples: [{ id: 's1', kind: 'sample', title: 'Break', status: 'withdrawn' }] }))[0].summary).toMatch(/not what the audio contains/);
    expect(sampleDeclarationCheck(base())[0].summary).toMatch(/not what the audio contains/);
  });

  describe('voice & likeness consent', () => {
    const virtual = { id: 'a', type: 'virtual' as const };
    const ref = (consent: NonNullable<AnalysisData['personaReferences'][0]['consent']> | null) => [{ kind: 'vocal' as const, authorizationStatus: 'unverified', consent }];
    const ok = { status: 'active', validFrom: '2026-01-01', validTo: null, aiSynthesisPermitted: true };
    const reasons = (d: Partial<AnalysisData>) => (consentRequirementCheck(base(d))[0].details.missing as { reason: string }[] | undefined)?.map((m) => m.reason);
    it('requires an active, in-date consent that permits AI synthesis', () => {
      expect(consentRequirementCheck(base({ artist: virtual, personaReferences: ref(ok) }))[0].finding).toBe('ok');
      expect(reasons({ artist: virtual, personaReferences: ref(null) })).toEqual(['no consent record linked']);
      expect(reasons({ artist: virtual, personaReferences: ref({ ...ok, status: 'revoked' }) })).toEqual(['consent is revoked']);
      expect(reasons({ artist: virtual, personaReferences: ref({ ...ok, validTo: '2026-06-30' }) })).toEqual(['consent is outside its validity period']);
      expect(reasons({ artist: virtual, personaReferences: ref({ ...ok, validFrom: '2027-01-01' }) })).toEqual(['consent is outside its validity period']);
      expect(reasons({ artist: virtual, personaReferences: ref({ ...ok, aiSynthesisPermitted: false }) })).toEqual(['consent does not permit AI synthesis']);
    });
  });

  it('summary never says cleared/original and always carries the disclaimer', async () => {
    const results = await runAnalysers(base({ assetVersions: [file], claims: [{ rightType: 'recording', status: 'verified', shareBp: 10000, holderId: 'h' }], contributions: [{ role: 'producer', creationMode: 'human' }] }));
    const s = summarise(results);
    expect(s.disclaimer).toMatch(/NOT proof of originality, ownership or legal clearance/);
    expect(s.notRun).toContain('audio_fingerprint');
    expect(JSON.stringify(results.map((r) => r.finding))).not.toMatch(/original|cleared|safe/i);
  });
});
