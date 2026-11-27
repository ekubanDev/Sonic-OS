import {
  SAMPLE_AUDIO_PRODUCER_PLAN, SAMPLE_COMPOSITION, SAMPLE_LYRICS, SAMPLE_PRODUCTION_BRIEF, SAMPLE_VOCAL_DIRECTION,
} from '../../agents/runtime/creative-samples';
import { creativeOutputViolations } from './creative-output-checks';
import { hygieneFindings, hygieneViolations } from './prompt-hygiene';
import { voicePolicyViolations } from './voice-policy';

const clone = <T>(o: T): T => JSON.parse(JSON.stringify(o)) as T;

describe('prompt hygiene (a heuristic screen, not proof of originality)', () => {
  it.each([
    'Make it in the style of Burna Boy',
    'sounds like Beyoncé with more guitar',
    'Sounds Like Michael Jackson',
    'a cover of Shape of You',
    'channeling Fela Kuti',
    'in the vein of The Beatles',
    'imitation of Sade Adu',
  ])('flags an imitation request: %s', (text) => {
    expect(hygieneFindings(text).map((f) => f.kind)).toContain('imitation_request');
  });
  it.each([
    'in the style of Ghanaian highlife',
    'reminiscent of West African guitar music',
    'sounds like a warm sunrise over the market',
    'a driving amapiano groove with log drums',
    'in the manner of traditional Gospel choirs',
    'Warm palm-wine guitar, 106 BPM, G major',
  ])('does not flag musical qualities, genres or traditions: %s', (text) => {
    expect(hygieneFindings(text)).toEqual([]);
  });
  it('flags links and e-mail addresses', () => {
    expect(hygieneFindings('see https://example.com/track and mail me@example.com').map((f) => f.kind)).toEqual(['external_reference', 'external_reference']);
  });
  it('gives the agent an actionable message', () => {
    expect(hygieneViolations('generationPrompt', 'sounds like Beyoncé')[0]).toMatch(/Describe the musical qualities you want/);
  });
});

describe('voice policy', () => {
  it('never allows voice cloning', () => {
    expect(voicePolicyViolations({ mode: 'cloned_voice', consentRecordId: '11111111-1111-1111-1111-111111111111' })[0]).toMatch(/Voice cloning is not available/);
  });
  it('a persona voice needs a consent record id (SONIC and the database verify it is valid)', () => {
    expect(voicePolicyViolations({ mode: 'persona_voice' })[0]).toMatch(/requires voiceIdentity.consentRecordId/);
    expect(voicePolicyViolations({ mode: 'persona_voice', consentRecordId: '11111111-1111-1111-1111-111111111111' })).toEqual([]);
  });
  it('generic and no voice need no identity consent', () => {
    expect(voicePolicyViolations({ mode: 'generic_voice' })).toEqual([]);
    expect(voicePolicyViolations({ mode: 'none' })).toEqual([]);
  });
});

describe('creative output checks', () => {
  const v = (agent: string, out: unknown, taskInput: unknown = {}) => creativeOutputViolations(agent, out, { taskInput });

  it('accepts every sample (the demonstration content is itself valid)', () => {
    expect(v('lyricist', SAMPLE_LYRICS)).toEqual([]);
    expect(v('composer', SAMPLE_COMPOSITION)).toEqual([]);
    expect(v('vocal_director', SAMPLE_VOCAL_DIRECTION)).toEqual([]);
    expect(v('audio_producer', SAMPLE_AUDIO_PRODUCER_PLAN)).toEqual([]);
    expect(v('ar_director', { productionBrief: SAMPLE_PRODUCTION_BRIEF }, { context: { mode: 'production_brief' } })).toEqual([]);
  });
  it('ignores agents it has no rules for', () => {
    expect(v('market_scout', {})).toEqual([]);
  });

  describe('lyricist', () => {
    it('refuses lyrics that ask to imitate a named artist, in any section, title or alternate', () => {
      const bad = clone(SAMPLE_LYRICS);
      bad.sections[0].lines[0] = 'Sing it just like Burna Boy would';
      bad.alternates[0].title = 'In the style of Fela Kuti';
      const errors = v('lyricist', bad);
      expect(errors.some((e) => e.includes('section "Verse 1"'))).toBe(true);
      expect(errors.some((e) => e.includes('alternate 1 title'))).toBe(true);
    });
    it('refuses duplicate section names, empty sections and a language that was not requested', () => {
      const bad = clone(SAMPLE_LYRICS);
      bad.sections[2].name = 'Verse 1';
      bad.sections[1].lines = [' '];
      const errors = v('lyricist', bad, { context: { languages: ['tw'] } });
      expect(errors.join(' ')).toMatch(/two sections named "Verse 1"/);
      expect(errors.join(' ')).toMatch(/section "Chorus" has no text/);
      expect(errors.join(' ')).toMatch(/language "en" is not one of the requested languages \(tw\)/);
    });
  });

  describe('composer', () => {
    it('refuses a generator prompt that names who to sound like, or contains a link', () => {
      expect(v('composer', { ...clone(SAMPLE_COMPOSITION), generationPrompt: 'A groove that sounds like Burna Boy with bright guitars and a big chorus' }).join(' ')).toMatch(/imitation of a named artist/);
      expect(v('composer', { ...clone(SAMPLE_COMPOSITION), generationPrompt: 'Bright guitars, see https://example.com for the reference track please' }).join(' ')).toMatch(/external reference/);
    });
    it('refuses a duration that contradicts the structure and tempo, or exceeds the provider maximum', () => {
      expect(v('composer', { ...clone(SAMPLE_COMPOSITION), durationSeconds: 300 }).join(' ')).toMatch(/structure adds up to about/);
      expect(v('composer', clone(SAMPLE_COMPOSITION), { context: { durationSeconds: 20 } }).join(' ')).toMatch(/exceeds the maximum 20/);
    });
    it('refuses a contradiction between vocals and the instrumental recommendation', () => {
      expect(v('composer', { ...clone(SAMPLE_COMPOSITION), vocals: { present: false, style: '' }, instrumentalOnlyRecommended: false }).join(' ')).toMatch(/must agree/);
    });
  });

  describe('vocal director', () => {
    it('refuses voice cloning outright', () => {
      const bad = clone(SAMPLE_VOCAL_DIRECTION);
      bad.voiceIdentity.mode = 'cloned_voice';
      expect(v('vocal_director', bad).join(' ')).toMatch(/Voice cloning is not available/);
    });
    it('refuses a persona voice with no consent id, and offers the generic fallback', () => {
      const bad = clone(SAMPLE_VOCAL_DIRECTION);
      bad.voiceIdentity.mode = 'persona_voice';
      expect(v('vocal_director', bad).join(' ')).toMatch(/choose generic_voice/);
    });
    it('keeps vocal presence and voice mode consistent', () => {
      const none = { ...clone(SAMPLE_VOCAL_DIRECTION), vocalPresence: 'none' };
      expect(v('vocal_director', none).join(' ')).toMatch(/voiceIdentity.mode must be "none"/);
      const silentVoice = clone(SAMPLE_VOCAL_DIRECTION);
      silentVoice.voiceIdentity.mode = 'none';
      expect(v('vocal_director', silentVoice).join(' ')).toMatch(/cannot be "none"/);
    });
    it('refuses delivery guidance that names a real person to sound like', () => {
      const bad = clone(SAMPLE_VOCAL_DIRECTION);
      bad.delivery.style = 'Sounds like Adele in the chorus';
      expect(v('vocal_director', bad).join(' ')).toMatch(/imitation of a named artist/);
    });
  });

  describe('audio producer', () => {
    it('refuses a mix outside the allowed ranges and a profile that is not a mastering profile', () => {
      const bad = clone(SAMPLE_AUDIO_PRODUCER_PLAN) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      bad.processingPlan.mix = { gainDb: 40 };
      bad.processingPlan.masteringProfile = 'convert_flac';
      bad.processingPlan.deliveryFormats = ['streaming_standard'];
      const errors = v('audio_producer', bad).join(' ');
      expect(errors).toMatch(/processingPlan.mix is invalid: gainDb must be a number between/);
      expect(errors).toMatch(/masteringProfile "convert_flac" is not a mastering profile/);
      expect(errors).toMatch(/deliveryFormats entry "streaming_standard" is not a conversion profile/);
    });
    it('refuses a fade-out longer than the planned track', () => {
      const bad = clone(SAMPLE_AUDIO_PRODUCER_PLAN) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      bad.processingPlan.mix = { fadeOutSeconds: 30 };
      expect(v('audio_producer', bad).join(' ')).toMatch(/shorter than the track/);
    });
  });

  describe('A&R director', () => {
    it('requires a production brief only in production-brief mode, and applies hygiene to it', () => {
      expect(v('ar_director', {}, { context: { mode: 'production_brief' } })[0]).toMatch(/productionBrief is required/);
      expect(v('ar_director', {}, { context: {} })).toEqual([]);
      const bad = { productionBrief: { ...clone(SAMPLE_PRODUCTION_BRIEF), sonicDirection: 'Sounds like Wizkid, mostly' } };
      expect(v('ar_director', bad, { context: { mode: 'production_brief' } }).join(' ')).toMatch(/imitation of a named artist/);
    });
  });
});

describe('quality reviewer checks (an opinion that cannot hear)', () => {
  const { SAMPLE_QUALITY_OPINION } = require('../../agents/runtime/creative-samples'); // eslint-disable-line @typescript-eslint/no-var-requires
  const v = (o: unknown) => creativeOutputViolations('quality_reviewer', o, { taskInput: {} });
  it('accepts the sample', () => expect(v(SAMPLE_QUALITY_OPINION)).toEqual([]));
  it('refuses an opinion on vocal intelligibility: it needs listening', () => {
    const bad = clone(SAMPLE_QUALITY_OPINION);
    bad.dimensions[2] = { dimension: 'vocal_intelligibility', outcome: 'positive', basis: 'lyrics', rationale: 'Clear lyrics', confidence: 0.8 };
    expect(v(bad).join(' ')).toMatch(/cannot be judged without listening/);
  });
  it('keeps outcome and basis consistent, and each dimension unique', () => {
    const bad = clone(SAMPLE_QUALITY_OPINION);
    bad.dimensions[0].basis = 'none';
    bad.dimensions[3].outcome = 'not_assessed';
    bad.dimensions[4].dimension = 'brief_alignment';
    const errors = v(bad).join(' ');
    expect(errors).toMatch(/brief_alignment has an opinion but no basis/);
    expect(errors).toMatch(/production_consistency is not_assessed, so its basis must be "none"/);
    expect(errors).toMatch(/exactly once/);
  });
  it('does not allow an overall "positive" when little could be assessed, and requires the no-listening statement', () => {
    const thin = clone(SAMPLE_QUALITY_OPINION);
    thin.overall = 'positive';
    for (const d of thin.dimensions) if (d.dimension !== 'brief_alignment') { d.outcome = 'not_assessed'; d.basis = 'none'; }
    expect(v(thin).join(' ')).toMatch(/fewer than three dimensions/);
    const claims = clone(SAMPLE_QUALITY_OPINION);
    claims.basisStatement = 'This sounds great and is well produced.';
    expect(v(claims).join(' ')).toMatch(/did not listen/);
  });
});
