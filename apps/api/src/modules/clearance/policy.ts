/**
 * Rights clearance policy — deterministic, versioned, side-effect free.
 *
 * Given a snapshot of everything SONIC knows about a subject's rights, it
 * returns ELIGIBLE / NEEDS_REVIEW / BLOCKED plus findings. Every finding names
 * the records it relied on, so a reviewer (or an auditor, years later) can see
 * WHY. The same input always yields the same output.
 *
 *   BLOCKED       at least one finding says the intended use must not proceed
 *   NEEDS_REVIEW  nothing blocks, but evidence is missing, thin or ambiguous
 *   ELIGIBLE      everything the policy requires is present and consistent
 *
 * What ELIGIBLE does NOT mean: it is "meets policy v1 on the recorded
 * evidence". It is not a legal opinion, and it never authorises a release —
 * that needs a human review and a separate human authorisation.
 *
 * Changing any rule means a NEW policy version; old clearances keep the
 * version they were decided under.
 */
export const POLICY_VERSION = 'clearance-policy/1.1.0';

export type Outcome = 'ELIGIBLE' | 'NEEDS_REVIEW' | 'BLOCKED';
export type Severity = 'BLOCK' | 'REVIEW';
export type RightType = 'composition' | 'recording' | 'lyrics' | 'voice' | 'likeness' | 'artwork' | 'video';

export interface IntendedUse {
  uses: string[];          // e.g. ['streaming', 'sync']
  territories: string[];   // ['WORLD'] or ISO codes
  from: string;            // YYYY-MM-DD
  to: string | null;       // null = open-ended
  commercial: boolean;
}

export interface ClearanceInput {
  subject: { id: string; kind: 'work' | 'recording' | 'audiovisual' | 'asset' | 'artist'; title: string; hasLyrics: boolean; workLinked: boolean };
  revision: number;
  intended: IntendedUse;
  today: string;
  holders: { id: string; name: string; isSelf: boolean }[];
  claims: { id: string; rightType: RightType; holderId: string; shareBp: number; status: string; territories: string[]; from: string | null; to: string | null }[];
  grants: { id: string; rightType: RightType; licensorId: string; licenseeId: string | null; usageScope: string[]; territories: string[]; validFrom: string; validTo: string | null; exclusive: boolean; status: string }[];
  agreements: { id: string; holderId: string; type: string; from: string; to: string | null; status: string; territories: string[]; restrictions: Record<string, unknown> }[];
  consents: { id: string; holderId: string; kind: 'voice' | 'likeness' | 'name'; status: string; validFrom: string; validTo: string | null; territories: string[]; aiSynthesis: boolean }[];
  contributions: { id: string; holderId: string; role: string; mode: string; status: string }[];
  disputes: { id: string; status: string; rightType: string | null; reason: string }[];
  samples: { id: string; title: string; status: string; agreementId: string | null }[];
  provenance: { id: string; provider: string; model: string; modelVersion: string; generatedAt: string; simulated: boolean; license: { id: string; commercialUse: string; outputOwnership: string; validFrom: string; validTo: string | null } | null }[];
  evidenceIds: string[];
  originality: { id: string; stale: boolean; findingsRequireReview: boolean } | null;
  splits: { id: string; kind: string; from: string; to: string | null; status: string }[];
  personaRefs: { kind: 'visual' | 'vocal' | 'likeness'; consentId: string | null }[];
}

export interface Finding {
  code: string;
  severity: Severity;
  message: string;
  rightType?: RightType;
  /** IDs of the records this finding relied on (claims, grants, consents, agreements, ...). */
  refs: string[];
}

export interface ClearanceDecision {
  outcome: Outcome;
  policyVersion: string;
  findings: Finding[];
  explanation: string;
}

// ------------------------------------------------------------------ helpers ---
const WORLD = 'WORLD';
const overlap = (aFrom: string | null, aTo: string | null, bFrom: string, bTo: string | null): boolean =>
  (aTo === null || aTo >= bFrom) && (bTo === null || (aFrom ?? '0000-01-01') <= bTo);

/** Does a window [validFrom, validTo] fully contain the intended period? */
const coversPeriod = (validFrom: string, validTo: string | null, u: IntendedUse): boolean =>
  validFrom <= u.from && (validTo === null || (u.to !== null && validTo >= u.to));

const coversTerritories = (offered: string[], u: IntendedUse): boolean =>
  offered.includes(WORLD) || (!u.territories.includes(WORLD) && u.territories.every((t) => offered.includes(t)));

const coversUses = (scope: string[], u: IntendedUse): boolean => scope.includes('all') || u.uses.every((x) => scope.includes(x));

const requiredRights = (i: ClearanceInput): RightType[] => {
  switch (i.subject.kind) {
    case 'work': return i.subject.hasLyrics ? ['composition', 'lyrics'] : ['composition'];
    // A recording's composition rights live on the work's own rights record; release
    // authorisation requires the recording AND its work to be cleared separately.
    case 'recording': return ['recording'];
    case 'audiovisual': return ['video'];
    default: return [];
  }
};

const holderName = (i: ClearanceInput, id: string) => i.holders.find((h) => h.id === id)?.name ?? 'an unknown holder';
const isSelf = (i: ClearanceInput, id: string) => i.holders.find((h) => h.id === id)?.isSelf === true;
const ACTIVE_CLAIM = new Set(['asserted', 'verified', 'disputed']);

// -------------------------------------------------------------------- rules ---
type Rule = (i: ClearanceInput) => Finding[];

/** R1 — unresolved disputes block. */
const disputes: Rule = (i) =>
  i.disputes.filter((d) => d.status === 'open' || d.status === 'under_review').map((d) => ({
    code: 'open_dispute', severity: 'BLOCK' as const, message: `An unresolved rights dispute is on record: "${d.reason.slice(0, 120)}".`,
    rightType: (d.rightType ?? undefined) as RightType | undefined, refs: [d.id],
  }));

/** R2 — samples: a sample without a licence blocks; a licensed one must actually cover the intended use. */
const samples: Rule = (i) => {
  const out: Finding[] = [];
  for (const s of i.samples.filter((x) => x.status !== 'withdrawn')) {
    if (s.status === 'unlicensed' || s.status === 'declared' || !s.agreementId) {
      out.push({ code: 'unlicensed_sample', severity: 'BLOCK', message: `Declared sample/reference "${s.title}" has no licence on record.`, refs: [s.id] });
      continue;
    }
    const ag = i.agreements.find((a) => a.id === s.agreementId);
    if (!ag || ag.status !== 'active') out.push({ code: 'sample_licence_inactive', severity: 'BLOCK', message: `The licence for sample "${s.title}" is not active.`, refs: [s.id, s.agreementId] });
    else if (!coversPeriod(ag.from, ag.to, i.intended) || !coversTerritories(ag.territories, i.intended)) {
      out.push({ code: 'sample_licence_scope', severity: 'BLOCK', message: `The licence for sample "${s.title}" does not cover the intended territories or period.`, refs: [s.id, ag.id] });
    }
  }
  return out;
};

/** R3 — voice and likeness consent (separate from copyright ownership). */
const consents: Rule = (i) => {
  const out: Finding[] = [];
  const need: { holderId: string | null; kind: 'voice' | 'likeness'; why: string; ref: string }[] = [];
  for (const c of i.contributions.filter((x) => x.status === 'active' && x.mode !== 'human' && ['vocalist', 'performer'].includes(x.role) && !isSelf(i, x.holderId))) {
    need.push({ holderId: c.holderId, kind: 'voice', why: `${holderName(i, c.holderId)}'s voice is used in AI-involved work`, ref: c.id });
  }
  for (const r of i.personaRefs) {
    if (!r.consentId) out.push({ code: 'consent_missing', severity: 'BLOCK', message: `A ${r.kind} reference for the virtual persona has no consent record.`, refs: [] });
  }
  for (const n of need) {
    const candidates = i.consents.filter((c) => c.holderId === n.holderId && c.kind === n.kind);
    const active = candidates.filter((c) => c.status === 'active');
    if (candidates.length === 0) { out.push({ code: 'consent_missing', severity: 'BLOCK', message: `${n.why}, but no ${n.kind} consent is recorded.`, rightType: n.kind, refs: [n.ref] }); continue; }
    if (active.length === 0) { out.push({ code: 'consent_revoked', severity: 'BLOCK', message: `${n.why}, but every ${n.kind} consent on record is revoked.`, rightType: n.kind, refs: candidates.map((c) => c.id) }); continue; }
    const usable = active.filter((c) => c.aiSynthesis);
    if (usable.length === 0) { out.push({ code: 'consent_scope', severity: 'BLOCK', message: `${n.why}, but the ${n.kind} consent does not permit AI synthesis.`, rightType: n.kind, refs: active.map((c) => c.id) }); continue; }
    const covering = usable.filter((c) => coversPeriod(c.validFrom, c.validTo, i.intended) && coversTerritories(c.territories, i.intended));
    if (covering.length === 0) out.push({ code: 'consent_window', severity: 'REVIEW', message: `${n.why}; the ${n.kind} consent does not fully cover the intended territories or period.`, rightType: n.kind, refs: usable.map((c) => c.id) });
  }
  return out;
};

/** R4 — AI provider terms. Commercial-use permission is NOT ownership; they are checked separately. */
const providerTerms: Rule = (i) => {
  const out: Finding[] = [];
  for (const p of i.provenance) {
    const label = `${p.provider} ${p.model} ${p.modelVersion}`;
    if (!p.license) { out.push({ code: 'provider_terms_unknown', severity: 'REVIEW', message: `No licence terms are recorded for ${label}.`, refs: [p.id] }); continue; }
    const l = p.license;
    if (i.intended.commercial && l.commercialUse === 'prohibited') out.push({ code: 'provider_prohibits_commercial_use', severity: 'BLOCK', message: `The ${label} licence prohibits commercial use.`, refs: [p.id, l.id] });
    else if (i.intended.commercial && (l.commercialUse === 'restricted' || l.commercialUse === 'unknown')) out.push({ code: 'provider_commercial_use_unconfirmed', severity: 'REVIEW', message: `Commercial use under the ${label} licence is ${l.commercialUse}.`, refs: [p.id, l.id] });
    if (l.outputOwnership === 'provider') out.push({ code: 'provider_owns_output', severity: 'BLOCK', message: `Under the ${label} licence the provider owns generated output.`, refs: [p.id, l.id] });
    else if (l.outputOwnership === 'unclear') out.push({ code: 'output_ownership_unresolved', severity: 'REVIEW', message: `Ownership of ${label} output is unclear: permission to use output commercially does not establish copyright ownership.`, refs: [p.id, l.id] });
    if (!(l.validFrom <= p.generatedAt.slice(0, 10) && (l.validTo === null || l.validTo >= p.generatedAt.slice(0, 10)))) {
      out.push({ code: 'provider_terms_not_in_force', severity: 'REVIEW', message: `The recorded ${label} licence was not in force on the generation date.`, refs: [p.id, l.id] });
    }
  }
  return out;
};


/**
 * R4b — a SIMULATED provider's output is synthetic test audio, not a real generation. It can never be cleared for release,
 * whatever else is recorded. (Added in 1.1.0.)
 */
const simulatedOutput: Rule = (i) =>
  i.provenance.filter((p) => p.simulated).map((p) => ({
    code: 'simulated_output', severity: 'BLOCK' as const,
    message: `This item was produced by a SIMULATED provider (${p.provider} ${p.model}). It is synthetic test audio, not a real generation, and cannot be cleared for release.`, refs: [p.id],
  }));

/**
 * R8b — authorship of AI-generated output. Where output was generated by a model and no human authorship contribution
 * (composer, lyricist, arranger, performer, vocalist or producer working by hand or with AI assistance) is recorded, whether
 * copyright subsists is uncertain and depends on the jurisdiction. The engine does not decide that: it asks for legal review.
 * A brief or an approval is human DIRECTION, not recorded authorship. (Added in 1.1.0.)
 */
const AUTHORSHIP_ROLES = ['composer', 'lyricist', 'arranger', 'performer', 'vocalist', 'producer'];
const aiAuthorship: Rule = (i) => {
  if (i.provenance.length === 0) return [];
  const human = i.contributions.some((c) => c.status === 'active' && AUTHORSHIP_ROLES.includes(c.role) && (c.mode === 'human' || c.mode === 'ai_assisted'));
  if (human) return [];
  return [{
    code: 'ai_authorship_uncertain', severity: 'REVIEW' as const,
    message: 'This item includes AI-generated output and no human authorship contribution is recorded. Whether copyright protection applies is uncertain and depends on the jurisdiction: get legal review before relying on ownership.',
    refs: i.provenance.map((p) => p.id),
  }];
};

/** R5 — ownership of each required right. Conflicts block; gaps need review. */
const ownership: Rule = (i) => {
  const out: Finding[] = [];
  for (const right of requiredRights(i)) {
    const claims = i.claims.filter((c) => c.rightType === right && ACTIVE_CLAIM.has(c.status));
    const verified = claims.filter((c) => c.status === 'verified' && overlap(c.from, c.to, i.intended.from, i.intended.to));
    const total = verified.reduce((n, c) => n + c.shareBp, 0);
    const all = claims.reduce((n, c) => n + c.shareBp, 0);
    if (claims.some((c) => c.status === 'disputed') || all > 10000) {
      out.push({ code: 'ownership_conflict', severity: 'BLOCK', message: `Ownership claims for ${right} conflict (${all / 100}% claimed across ${claims.length} claims).`, rightType: right, refs: claims.map((c) => c.id) });
    } else if (verified.length === 0) {
      out.push({ code: 'ownership_unverified', severity: 'REVIEW', message: `No verified ownership claim exists for ${right}.`, rightType: right, refs: claims.map((c) => c.id) });
    } else if (total < 10000) {
      out.push({ code: 'ownership_incomplete', severity: 'REVIEW', message: `Verified ${right} ownership accounts for ${total / 100}% of the right, not 100%.`, rightType: right, refs: verified.map((c) => c.id) });
    }
  }
  return out;
};

/** R6 — rights held by third parties need an inbound grant covering the use, territory and period. */
const grants: Rule = (i) => {
  const out: Finding[] = [];
  for (const right of requiredRights(i)) {
    const external = [...new Set(i.claims.filter((c) => c.rightType === right && c.status === 'verified' && !isSelf(i, c.holderId)).map((c) => c.holderId))];
    for (const holderId of external) {
      const mine = i.grants.filter((g) => g.rightType === right && g.licensorId === holderId && g.licenseeId === null);
      if (mine.length === 0) { out.push({ code: 'grant_missing', severity: 'REVIEW', message: `${holderName(i, holderId)} holds ${right} rights but no grant to this workspace is recorded.`, rightType: right, refs: [holderId] }); continue; }
      const live = mine.filter((g) => g.status === 'active');
      if (live.length === 0) { out.push({ code: 'grant_inactive', severity: 'BLOCK', message: `Every ${right} grant from ${holderName(i, holderId)} is ${mine[0].status}.`, rightType: right, refs: mine.map((g) => g.id) }); continue; }
      if (!live.some((g) => coversUses(g.usageScope, i.intended) && coversTerritories(g.territories, i.intended) && coversPeriod(g.validFrom, g.validTo, i.intended))) {
        out.push({ code: 'use_outside_grant', severity: 'BLOCK', message: `The intended use, territories or period exceed the ${right} grant from ${holderName(i, holderId)}.`, rightType: right, refs: live.map((g) => g.id) });
      }
    }
  }
  return out;
};

/** R7 — exclusivity granted to someone else, and third-party restrictions in agreements. */
const restrictions: Rule = (i) => {
  const out: Finding[] = [];
  for (const g of i.grants.filter((x) => x.status === 'active' && x.exclusive && x.licenseeId !== null)) {
    if (overlap(g.validFrom, g.validTo, i.intended.from, i.intended.to) && (g.territories.includes(WORLD) || i.intended.territories.includes(WORLD) || g.territories.some((t) => i.intended.territories.includes(t))) && g.usageScope.some((u) => i.intended.uses.includes(u) || u === 'all')) {
      out.push({ code: 'exclusivity_conflict', severity: 'BLOCK', message: `An exclusive ${g.rightType} grant to ${holderName(i, g.licenseeId!)} overlaps the intended use.`, rightType: g.rightType, refs: [g.id] });
    }
  }
  for (const a of i.agreements.filter((x) => x.status === 'active')) {
    const r = a.restrictions;
    if (i.intended.commercial && r.noncommercial === true) out.push({ code: 'noncommercial_restriction', severity: 'BLOCK', message: `Agreement with ${holderName(i, a.holderId)} restricts use to non-commercial.`, refs: [a.id] });
    const excluded = Array.isArray(r.excludedTerritories) ? (r.excludedTerritories as string[]) : [];
    if (excluded.some((t) => i.intended.territories.includes(t) || i.intended.territories.includes(WORLD))) out.push({ code: 'territory_restriction', severity: 'BLOCK', message: `Agreement with ${holderName(i, a.holderId)} excludes territories the intended use includes.`, refs: [a.id] });
    if (!coversPeriod(a.from, a.to, i.intended) && ['sample', 'feature', 'producer', 'work_for_hire', 'commission'].includes(a.type)) {
      out.push({ code: 'agreement_period', severity: 'REVIEW', message: `Agreement with ${holderName(i, a.holderId)} does not cover the whole intended period.`, refs: [a.id] });
    }
  }
  return out;
};

/** R8 — every external contributor needs a verified claim or an active agreement. */
const contributors: Rule = (i) => {
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (const c of i.contributions.filter((x) => x.status === 'active' && x.role !== 'sampled_source' && !isSelf(i, x.holderId))) {
    if (seen.has(c.holderId)) continue;
    seen.add(c.holderId);
    const hasClaim = i.claims.some((k) => k.holderId === c.holderId && k.status === 'verified');
    const hasAgreement = i.agreements.some((a) => a.holderId === c.holderId && a.status === 'active');
    if (!hasClaim && !hasAgreement) out.push({ code: 'contributor_agreement_missing', severity: 'REVIEW', message: `${holderName(i, c.holderId)} (${c.role}) has no contributor agreement or verified claim on record.`, refs: [c.id] });
  }
  return out;
};

/** R9 — evidence, originality and splits. Absence of evidence is never a pass. */
const evidenceAndOriginality: Rule = (i) => {
  const out: Finding[] = [];
  if (i.evidenceIds.length === 0) out.push({ code: 'no_evidence', severity: 'REVIEW', message: 'No evidence documents are attached to this item.', refs: [] });
  if (!i.originality) out.push({ code: 'originality_not_assessed', severity: 'REVIEW', message: 'No originality assessment has been run.', refs: [] });
  else if (i.originality.stale) out.push({ code: 'originality_stale', severity: 'REVIEW', message: 'The latest originality assessment predates changes to the rights data.', refs: [i.originality.id] });
  else if (i.originality.findingsRequireReview) out.push({ code: 'originality_findings', severity: 'REVIEW', message: 'The originality assessment raised findings that need human review.', refs: [i.originality.id] });
  const holders = new Set(i.claims.filter((c) => c.status === 'verified').map((c) => c.holderId));
  if (holders.size > 1 && !i.splits.some((s) => s.status === 'active' && overlap(s.from, s.to, i.intended.from, i.intended.to))) {
    out.push({ code: 'no_active_royalty_split', severity: 'REVIEW', message: 'Several holders own this item but no active royalty split covers the intended period.', refs: [] });
  }
  return out;
};

export const RULES: readonly Rule[] = [disputes, samples, consents, providerTerms, simulatedOutput, ownership, grants, restrictions, contributors, aiAuthorship, evidenceAndOriginality];

export function evaluateClearance(input: ClearanceInput): ClearanceDecision {
  const findings = RULES.flatMap((r) => r(input));
  const blocking = findings.filter((f) => f.severity === 'BLOCK');
  const outcome: Outcome = blocking.length ? 'BLOCKED' : findings.length ? 'NEEDS_REVIEW' : 'ELIGIBLE';
  const explanation = outcome === 'ELIGIBLE'
    ? `Meets ${POLICY_VERSION} on the recorded evidence for "${input.subject.title}". This is not a legal opinion and does not authorise a release.`
    : outcome === 'BLOCKED'
      ? `Blocked by ${blocking.length} finding(s): ${blocking.map((f) => f.code).join(', ')}.${findings.length > blocking.length ? ` ${findings.length - blocking.length} further item(s) need review.` : ''}`
      : `${findings.length} item(s) need human review before this can be relied on: ${findings.map((f) => f.code).join(', ')}.`;
  return { outcome, policyVersion: POLICY_VERSION, findings, explanation };
}
