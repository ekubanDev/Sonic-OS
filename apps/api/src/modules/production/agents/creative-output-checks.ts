import { buildMixFilter, MASTERING_PROFILES, type MixParams } from '../audio/mastering-profiles';
import { hygieneViolations } from './prompt-hygiene';
import { voicePolicyViolations, type VoiceMode } from './voice-policy';

/**
 * Semantic checks that JSON Schema cannot express, run after schema validation for the creative agents.
 * A violation makes the output invalid: the agent gets ONE repair attempt with these messages, then the task fails
 * (same mechanism as the provenance guard). Pure and deterministic.
 */
export interface CreativeCheckContext {
  /** The task input the agent received (used for mode and language requirements). */
  taskInput: unknown;
}

const ctxOf = (i: unknown): { mode?: string; languages?: string[]; durationSeconds?: number } => {
  const c = (i as { context?: Record<string, unknown> } | null)?.context ?? {};
  return { mode: c.mode as string | undefined, languages: c.languages as string[] | undefined, durationSeconds: c.durationSeconds as number | undefined };
};

interface Section { name: string; lines: string[] }

function lyricViolations(label: string, title: string, sections: Section[]): string[] {
  const out = hygieneViolations(`${label} title`, title);
  const names = new Set<string>();
  for (const s of sections) {
    out.push(...hygieneViolations(`${label} section "${s.name}"`, s.lines.join('\n')));
    if (names.has(s.name)) out.push(`${label} has two sections named "${s.name}"; section names must be unique (e.g. "Verse 1", "Verse 2").`);
    names.add(s.name);
    if (s.lines.every((l) => l.trim() === '')) out.push(`${label} section "${s.name}" has no text.`);
  }
  return out;
}

export function creativeOutputViolations(agentKey: string, output: unknown, c: CreativeCheckContext): string[] {
  const o = output as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const input = ctxOf(c.taskInput);
  switch (agentKey) {
    case 'lyricist': {
      const errors = lyricViolations('lyrics', o.title, o.sections);
      (o.alternates ?? []).forEach((a: { label: string; title: string; sections: Section[] }, i: number) => errors.push(...lyricViolations(`alternate ${i + 1}`, a.title, a.sections)));
      if (input.languages?.length && !input.languages.includes(o.language)) errors.push(`language "${o.language}" is not one of the requested languages (${input.languages.join(', ')}).`);
      return errors;
    }
    case 'composer': {
      const errors = hygieneViolations('generationPrompt', o.generationPrompt);
      if (o.vocals && !o.vocals.present && o.instrumentalOnlyRecommended === false) errors.push('vocals.present is false but instrumentalOnlyRecommended is false; they must agree.');
      const bars = (o.structure as { bars: number }[]).reduce((n, s) => n + s.bars, 0);
      const seconds = (bars * 4 * 60) / o.tempoBpm; // 4 beats a bar: a rough sanity check, not a measurement
      // Providers generate short clips, so a spec may describe a full song while durationSeconds asks for an excerpt.
      // What is inconsistent is asking for MORE music than the structure describes.
      if (seconds > 0 && o.durationSeconds > seconds * 1.6) {
        errors.push(`structure adds up to about ${Math.round(seconds)}s at ${o.tempoBpm} BPM but durationSeconds is ${o.durationSeconds}; the requested length is longer than the structure describes (a shorter excerpt is fine).`);
      }
      if (input.durationSeconds && o.durationSeconds > input.durationSeconds) errors.push(`durationSeconds ${o.durationSeconds} exceeds the maximum ${input.durationSeconds} for the chosen provider.`);
      return errors;
    }
    case 'vocal_director': {
      const id = o.voiceIdentity as { mode: VoiceMode; consentRecordId?: string | null };
      const errors = voicePolicyViolations(id);
      if (o.vocalPresence === 'none' && id.mode !== 'none') errors.push('vocalPresence is "none" so voiceIdentity.mode must be "none".');
      if (o.vocalPresence !== 'none' && id.mode === 'none') errors.push(`vocalPresence is "${o.vocalPresence}" so voiceIdentity.mode cannot be "none".`);
      errors.push(...hygieneViolations('delivery guidance', JSON.stringify(o.delivery ?? {})));
      return errors;
    }
    case 'audio_producer': {
      const errors: string[] = [];
      const plan = o.processingPlan as { mix?: MixParams; masteringProfile: string; deliveryFormats: string[] };
      if (!MASTERING_PROFILES[plan.masteringProfile] || MASTERING_PROFILES[plan.masteringProfile].kind !== 'master') errors.push(`masteringProfile "${plan.masteringProfile}" is not a mastering profile.`);
      for (const f of plan.deliveryFormats) if (MASTERING_PROFILES[f]?.kind !== 'convert') errors.push(`deliveryFormats entry "${f}" is not a conversion profile.`);
      if (plan.mix && Object.keys(plan.mix).length > 0) {
        try { buildMixFilter(plan.mix, o.generationStrategy.durationSeconds); } catch (e) { errors.push(`processingPlan.mix is invalid: ${(e as Error).message}`); }
      }
      return errors;
    }
    case 'quality_reviewer': {
      const errors: string[] = [];
      const dims = o.dimensions as { dimension: string; outcome: string; basis: string }[];
      const seen = new Set(dims.map((d) => d.dimension));
      if (seen.size !== dims.length) errors.push('Each dimension must appear exactly once.');
      // Hearing is impossible: anything that needs listening must be reported as not assessed, with no basis.
      const voc = dims.find((d) => d.dimension === 'vocal_intelligibility');
      if (voc && (voc.outcome !== 'not_assessed' || voc.basis !== 'none')) errors.push('vocal_intelligibility cannot be judged without listening: outcome must be "not_assessed" and basis "none".');
      for (const d of dims) if (d.outcome === 'not_assessed' && d.basis !== 'none') errors.push(`${d.dimension} is not_assessed, so its basis must be "none".`);
      for (const d of dims) if (d.outcome !== 'not_assessed' && d.basis === 'none') errors.push(`${d.dimension} has an opinion but no basis; name what you read (brief, lyrics, composition_spec or measurements).`);
      const assessed = dims.filter((d) => d.outcome !== 'not_assessed').length;
      if (o.overall === 'positive' && assessed < 3) errors.push('overall cannot be "positive" when fewer than three dimensions could be assessed.');
      if (!/\b(did not|cannot|can not|could not|never)\b[^.]{0,40}\b(listen|hear)/i.test(o.basisStatement)) errors.push('basisStatement must say plainly that you did not listen to the audio.');
      return errors;
    }
    case 'ar_director': {
      if (input.mode === 'production_brief') {
        const b = o.productionBrief;
        if (!b) return ['context.mode is "production_brief", so productionBrief is required.'];
        return [...hygieneViolations('productionBrief.sonicDirection', b.sonicDirection ?? ''), ...hygieneViolations('productionBrief.concept', b.concept ?? '')];
      }
      return [];
    }
    default:
      return [];
  }
}
