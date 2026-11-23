import { compareTexts, lyricFinding, LYRICS_METHOD, LYRICS_METHOD_VERSION, MIN_TOKENS, tokenize } from './text-similarity';

/**
 * Originality analysers: pure functions over a snapshot of catalogue and rights
 * data (gathered under RLS by OriginalityService). Pure on purpose: every rule
 * is unit-testable, and no analyser can reach outside the tenant's data.
 *
 * Vocabulary rule (also enforced by a DB CHECK): no result ever says an asset
 * is "original". The strongest negative result is `no_match_found_in_corpus`,
 * which describes a STATED corpus, not the world.
 */
export type Finding =
  | 'match_found' | 'high_similarity' | 'moderate_similarity' | 'no_match_found_in_corpus'
  | 'inconclusive' | 'not_run' | 'inconsistency' | 'requirement_unmet' | 'ok';

export type Method =
  | 'exact_hash' | 'duplicate_asset' | 'audio_fingerprint' | 'lyrics_similarity' | 'metadata_consistency' | 'sample_declarations' | 'consent_requirements';

export interface AnalyserOutput {
  method: Method;
  methodVersion: string;
  corpusId: string | null;
  corpusLabel: string;
  score: number | null;
  finding: Finding;
  summary: string;
  details: Record<string, unknown>;
}

export interface AnalysisData {
  subject: { id: string; kind: 'work' | 'recording' | 'audiovisual' | 'asset' | 'artist'; title: string };
  assetVersions: { id: string; assetId: string; assetName: string; sha256: string; sizeBytes: number }[];
  /** Verified versions in the tenant with the same hash that belong to OTHER assets. */
  duplicateHashes: { sha256: string; assetId: string; assetName: string; versionId: string }[];
  titleDuplicates: { kind: string; id: string; title: string }[];
  lyrics: string | null;
  lyricCorpora: { corpusId: string | null; label: string; entries: { key: string; title: string; text: string }[] }[];
  audioCorpora: { id: string; name: string }[];
  provenance: { provider: string; model: string; modelVersion: string; licenseKnown: boolean; commercialUse: string | null; outputOwnership: string | null }[];
  contributions: { role: string; creationMode: string }[];
  claims: { rightType: string; status: string; shareBp: number; holderId: string }[];
  samples: { id: string; kind: string; title: string; status: string }[];
  artist: { id: string; type: 'human' | 'virtual' | 'hybrid' } | null;
  personaReferences: {
    kind: 'visual' | 'vocal' | 'likeness'; authorizationStatus: string;
    consent: { status: string; validFrom: string; validTo: string | null; aiSynthesisPermitted: boolean } | null;
  }[];
  today: string; // ISO date, injected for determinism
}

/** Plug-in point for audio fingerprinting. SONIC ships NO implementation. */
export interface AudioFingerprintProvider {
  readonly name: string;
  readonly version: string;
  match(input: { assetVersionId: string; sha256: string }, corpusId: string): Promise<{ entryKey: string; title: string; score: number }[]>;
}

const out = (o: Partial<AnalyserOutput> & Pick<AnalyserOutput, 'method' | 'finding' | 'summary'>): AnalyserOutput => ({
  methodVersion: '1', corpusId: null, corpusLabel: 'This workspace', score: null, details: {}, ...o,
});

// ---------------------------------------------------------------- exact hash ---
export function exactHashCheck(d: AnalysisData): AnalyserOutput[] {
  const label = 'Verified files in this workspace';
  if (d.assetVersions.length === 0) {
    return [out({ method: 'exact_hash', corpusLabel: label, finding: 'not_run', summary: 'No verified files are attached to this item, so there is nothing to hash-compare.' })];
  }
  const dupes = d.duplicateHashes.filter((x) => d.assetVersions.some((v) => v.sha256 === x.sha256));
  if (dupes.length > 0) {
    return [out({
      method: 'exact_hash', corpusLabel: label, score: 1, finding: 'match_found',
      summary: `${dupes.length} byte-identical file(s) already exist under other catalogue items.`,
      details: { matches: dupes.map((x) => ({ sha256: x.sha256, assetId: x.assetId, assetName: x.assetName })) },
    })];
  }
  return [out({
    method: 'exact_hash', corpusLabel: label, score: 0, finding: 'no_match_found_in_corpus',
    summary: 'No other file in this workspace is byte-identical. Exact hashing does not detect re-encoded or edited copies.',
    details: { filesChecked: d.assetVersions.length },
  })];
}

// -------------------------------------------------------- duplicate catalogue ---
export function duplicateAssetCheck(d: AnalysisData): AnalyserOutput[] {
  const label = 'Catalogue titles in this workspace';
  const sameFile = new Map<string, number>();
  for (const v of d.assetVersions) sameFile.set(v.sha256, (sameFile.get(v.sha256) ?? 0) + 1);
  const repeated = [...sameFile.entries()].filter(([, n]) => n > 1);
  if (d.titleDuplicates.length > 0 || repeated.length > 0) {
    return [out({
      method: 'duplicate_asset', corpusLabel: label, finding: 'match_found', score: d.titleDuplicates.length ? 1 : null,
      summary: [
        d.titleDuplicates.length ? `${d.titleDuplicates.length} other catalogue item(s) share this title.` : '',
        repeated.length ? `${repeated.length} file(s) were uploaded more than once as separate versions.` : '',
      ].filter(Boolean).join(' '),
      details: { titleDuplicates: d.titleDuplicates, repeatedVersions: repeated.map(([sha256, count]) => ({ sha256, count })) },
    })];
  }
  return [out({ method: 'duplicate_asset', corpusLabel: label, finding: 'no_match_found_in_corpus', score: 0, summary: 'No duplicate titles or repeated uploads found in this workspace.' })];
}

// -------------------------------------------------------------------- lyrics ---
export function lyricsSimilarityCheck(d: AnalysisData): AnalyserOutput[] {
  const base = { method: 'lyrics_similarity' as const, methodVersion: LYRICS_METHOD_VERSION };
  if (!d.lyrics || !d.lyrics.trim()) {
    return [out({ ...base, corpusLabel: 'None', finding: 'not_run', summary: 'This item has no lyrics text, so lyric similarity was not run.' })];
  }
  if (tokenize(d.lyrics).length < MIN_TOKENS) {
    return [out({ ...base, corpusLabel: 'None', finding: 'inconclusive', summary: `Lyrics are shorter than ${MIN_TOKENS} words, too short to compare reliably.` })];
  }
  const results: AnalyserOutput[] = [];
  for (const corpus of d.lyricCorpora) {
    let best: { key: string; title: string; score: number; jaccard: number; containment: number } | null = null;
    for (const e of corpus.entries) {
      const s = compareTexts(d.lyrics, e.text);
      if (!s.tooShort && (!best || s.score > best.score)) best = { key: e.key, title: e.title, score: s.score, jaccard: s.jaccard, containment: s.containmentOfA };
    }
    const label = `${corpus.label} (${corpus.entries.length} text${corpus.entries.length === 1 ? '' : 's'})`;
    if (corpus.entries.length === 0) {
      results.push(out({ ...base, corpusId: corpus.corpusId, corpusLabel: label, finding: 'not_run', summary: 'This reference corpus has no comparable texts.' }));
    } else if (!best) {
      results.push(out({ ...base, corpusId: corpus.corpusId, corpusLabel: label, finding: 'inconclusive', summary: 'No text in this corpus was long enough to compare.' }));
    } else {
      const finding = lyricFinding(best.score);
      results.push(out({
        ...base, corpusId: corpus.corpusId, corpusLabel: label, score: best.score, finding,
        summary: finding === 'no_match_found_in_corpus'
          ? `No similar lyrics found in this corpus (highest similarity ${best.score}). This is not proof the lyrics are original.`
          : `Lyrics resemble "${best.title}" (similarity ${best.score}). Human review recommended.`,
        details: { closest: { key: best.key, title: best.title }, jaccard: best.jaccard, containment: best.containment, limits: 'Detects verbatim or lightly edited text only; not paraphrase, translation, melody or rhythm.' },
      }));
    }
  }
  if (results.length === 0) results.push(out({ ...base, corpusLabel: 'None', finding: 'not_run', summary: 'No lyric corpus was available to compare against.' }));
  return results;
}

// ------------------------------------------------------------- audio (plugin) ---
export async function audioFingerprintCheck(d: AnalysisData, provider?: AudioFingerprintProvider): Promise<AnalyserOutput[]> {
  const base = { method: 'audio_fingerprint' as const };
  if (d.assetVersions.length === 0) {
    return [out({ ...base, corpusLabel: 'None', finding: 'not_run', summary: 'No verified audio file is attached.' })];
  }
  if (d.audioCorpora.length === 0) {
    return [out({
      ...base, corpusLabel: 'None configured', finding: 'not_run',
      summary: 'Not run: no authorised audio reference corpus is configured. SONIC does not search third-party catalogues it has no authorised access to.',
    })];
  }
  if (!provider) {
    return [out({ ...base, corpusLabel: 'None', finding: 'not_run', summary: 'Not run: no audio-fingerprint analyser plug-in is installed.' })];
  }
  const results: AnalyserOutput[] = [];
  for (const corpus of d.audioCorpora) {
    const matches: { entryKey: string; title: string; score: number }[] = [];
    for (const v of d.assetVersions) matches.push(...(await provider.match({ assetVersionId: v.id, sha256: v.sha256 }, corpus.id)));
    const best = matches.sort((a, b) => b.score - a.score)[0];
    results.push(out({
      ...base, methodVersion: `${provider.name}/${provider.version}`, corpusId: corpus.id, corpusLabel: corpus.name,
      score: best?.score ?? 0, finding: !best ? 'no_match_found_in_corpus' : best.score >= 0.8 ? 'high_similarity' : best.score >= 0.5 ? 'moderate_similarity' : 'no_match_found_in_corpus',
      summary: best ? `Closest reference: "${best.title}" (score ${best.score}).` : 'No fingerprint match in this corpus. This is not proof of originality.',
      details: { matches: matches.slice(0, 5) },
    }));
  }
  return results;
}

// ---------------------------------------------------- metadata / provenance ---
export function metadataConsistencyCheck(d: AnalysisData): AnalyserOutput[] {
  const issues: { code: string; message: string }[] = [];
  const humanOnly = d.contributions.length > 0 && d.contributions.every((c) => c.creationMode === 'human');
  if (d.provenance.length > 0 && humanOnly) {
    issues.push({ code: 'ai_provenance_but_human_only_contributions', message: 'AI generation provenance is recorded, but every contribution is marked human-made.' });
  }
  for (const p of d.provenance) {
    if (!p.licenseKnown) issues.push({ code: 'provenance_without_model_licence', message: `Provenance for ${p.provider} ${p.model} has no recorded model licence terms.` });
    else if (p.commercialUse !== 'permitted') issues.push({ code: 'model_licence_not_commercial', message: `Model licence for ${p.provider} ${p.model} does not permit commercial use (${p.commercialUse}).` });
    if (p.outputOwnership === 'provider' || p.outputOwnership === 'unclear') {
      issues.push({ code: 'model_output_ownership_unresolved', message: `Output ownership under ${p.provider} ${p.model} is "${p.outputOwnership}": commercial-use permission does not establish ownership.` });
    }
  }
  const verifiedByRight = new Map<string, number>();
  for (const c of d.claims.filter((x) => x.status === 'verified')) verifiedByRight.set(c.rightType, (verifiedByRight.get(c.rightType) ?? 0) + c.shareBp);
  for (const [right, total] of verifiedByRight) if (total < 10000) issues.push({ code: 'verified_ownership_incomplete', message: `Verified ${right} ownership totals ${total / 100}%, not 100%.` });
  const asserted = d.claims.filter((x) => x.status === 'asserted' || x.status === 'disputed');
  for (const right of new Set(asserted.map((c) => c.rightType))) {
    const total = asserted.filter((c) => c.rightType === right).reduce((n, c) => n + c.shareBp, 0);
    if (total > 10000) issues.push({ code: 'asserted_claims_exceed_100', message: `Asserted ${right} claims total ${total / 100}% (more than 100%): conflicting claims.` });
  }
  if (d.claims.length === 0 && d.contributions.length === 0) issues.push({ code: 'no_ownership_information', message: 'No contributions or ownership claims are recorded.' });
  return [out({
    method: 'metadata_consistency', corpusLabel: 'Recorded rights and provenance data', methodVersion: '1',
    finding: issues.length ? 'inconsistency' : 'ok',
    summary: issues.length ? `${issues.length} inconsistenc${issues.length === 1 ? 'y' : 'ies'} found in the recorded data.` : 'No inconsistencies between recorded metadata items. This does not establish ownership or originality.',
    details: { issues },
  })];
}

// --------------------------------------------------------------- samples ---
export function sampleDeclarationCheck(d: AnalysisData): AnalyserOutput[] {
  const active = d.samples.filter((s) => s.status !== 'withdrawn');
  if (active.length === 0) {
    return [out({
      method: 'sample_declarations', corpusLabel: 'Declarations made by the team', finding: 'ok', score: null,
      summary: 'No samples or reference assets were declared. This reflects what was declared, not what the audio contains.',
    })];
  }
  const unresolved = active.filter((s) => s.status !== 'licensed');
  return [out({
    method: 'sample_declarations', corpusLabel: 'Declarations made by the team',
    finding: unresolved.length ? 'requirement_unmet' : 'ok',
    summary: unresolved.length
      ? `${unresolved.length} of ${active.length} declared sample(s)/reference(s) have no licence on record.`
      : `All ${active.length} declared sample(s)/reference(s) have a recorded licence.`,
    details: { unresolved: unresolved.map((s) => ({ id: s.id, title: s.title, kind: s.kind, status: s.status })) },
  })];
}

// --------------------------------------------------------------- consents ---
export function consentRequirementCheck(d: AnalysisData): AnalyserOutput[] {
  const label = 'Persona references and consent records';
  if (!d.artist || d.artist.type === 'human' || d.personaReferences.length === 0) {
    return [out({
      method: 'consent_requirements', corpusLabel: label, finding: 'ok',
      summary: d.artist?.type === 'human' ? 'Human artist: voice and likeness consent is recorded per contributor under Rights, not via persona references.' : 'No voice or likeness references are attached to a virtual persona.',
    })];
  }
  const missing: { kind: string; reason: string }[] = [];
  for (const r of d.personaReferences) {
    const c = r.consent;
    if (!c) missing.push({ kind: r.kind, reason: 'no consent record linked' });
    else if (c.status !== 'active') missing.push({ kind: r.kind, reason: `consent is ${c.status}` });
    else if (c.validFrom > d.today || (c.validTo && c.validTo < d.today)) missing.push({ kind: r.kind, reason: 'consent is outside its validity period' });
    else if (!c.aiSynthesisPermitted) missing.push({ kind: r.kind, reason: 'consent does not permit AI synthesis' });
  }
  return [out({
    method: 'consent_requirements', corpusLabel: label,
    finding: missing.length ? 'requirement_unmet' : 'ok',
    summary: missing.length ? `${missing.length} voice/likeness reference(s) lack valid consent.` : 'Every voice/likeness reference has an active, in-date consent that permits AI synthesis.',
    details: { missing },
  })];
}

// ------------------------------------------------------------------ driver ---
export async function runAnalysers(d: AnalysisData, audio?: AudioFingerprintProvider): Promise<AnalyserOutput[]> {
  return [
    ...exactHashCheck(d),
    ...duplicateAssetCheck(d),
    ...(await audioFingerprintCheck(d, audio)),
    ...lyricsSimilarityCheck(d),
    ...metadataConsistencyCheck(d),
    ...sampleDeclarationCheck(d),
    ...consentRequirementCheck(d),
  ];
}

export const ORIGINALITY_DISCLAIMER =
  'These checks look for specific, listed problems against the stated reference corpora only. A low similarity score or an absence of findings is NOT proof of originality, ownership or legal clearance.';

export function summarise(results: AnalyserOutput[]) {
  const concern = results.filter((r) => ['match_found', 'high_similarity', 'moderate_similarity', 'inconsistency', 'requirement_unmet'].includes(r.finding));
  return {
    status: concern.length ? 'findings_require_review' : 'no_findings',
    findingsRequiringReview: concern.map((r) => ({ method: r.method, finding: r.finding })),
    notRun: results.filter((r) => r.finding === 'not_run').map((r) => r.method),
    inconclusive: results.filter((r) => r.finding === 'inconclusive').map((r) => r.method),
    disclaimer: ORIGINALITY_DISCLAIMER,
  };
}
