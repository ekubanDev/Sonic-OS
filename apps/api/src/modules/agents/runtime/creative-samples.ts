/**
 * Deterministic, schema-valid sample outputs for the creative agents, used by the fake runtime and by tests.
 * They are the "Afro-fusion for a SONIC OS virtual artist" demonstration content. They are NOT claimed to be
 * original or cleared: like real agent output they carry limitations and go through the originality and rights flow.
 */
export const SAMPLE_PRODUCTION_BRIEF = {
  title: 'Golden Hour',
  concept: 'An uplifting contemporary Afro-fusion single for a virtual artist: joyful resilience, community and morning light, with Ghanaian rhythmic influences carried by guitar and percussion.',
  genres: ['Afro-fusion', 'Highlife', 'Amapiano', 'Alt-R&B'],
  audience: 'Global diaspora listeners aged 18-34, plus playlist and sync use for uplifting lifestyle content.',
  languages: ['en'],
  mood: ['uplifting', 'warm', 'communal'],
  tempoRange: { minBpm: 100, maxBpm: 112 },
  lyricalDirection: 'A hopeful, specific message about starting again together; plain imagery, a chorus that is easy to sing back.',
  sonicDirection: 'Palm-wine style guitar figures over a log-drum bass, syncopated highlife-influenced percussion, airy layered backing vocals, clean modern low end.',
  vocalDirection: 'A warm lead voice with light backing harmonies; a generic synthetic voice unless a verified voice consent exists.',
  commercialPositioning: 'Radio-friendly structure (about three minutes), strong hook in the first 30 seconds, suited to streaming playlists.',
  constraints: ['No imitation of existing artists or songs', 'Cultural references reviewed by a person familiar with the tradition', 'Rights and originality review before any release'],
  successCriteria: ['Hook present within the first 30 seconds', 'Technical checks pass', 'Human reviewers approve the direction'],
};

export const SAMPLE_LYRICS = {
  title: 'Golden Hour',
  language: 'en',
  sections: [
    { name: 'Verse 1', lines: ['Morning finds us at the door again', 'Dust on our shoes and a song in the lane', 'We carry the heavy, we share the load', 'Nobody walks alone on this road'] },
    { name: 'Chorus', lines: ['Golden hour, lift us up', 'Every small light fills the cup', 'Hands in the air, we begin once more', 'Golden hour, open the door'] },
    { name: 'Verse 2', lines: ['Market voices and a drum in the air', 'Neighbours singing like they have no care', 'We planted a hope and we watered it slow', 'Now look how the morning begins to grow'] },
    { name: 'Chorus (final)', lines: ['Golden hour, lift us up', 'Every small light fills the cup', 'Hands in the air, we begin once more', 'Golden hour, open the door'] },
  ],
  themes: ['Joyful resilience', 'Community', 'New beginnings'],
  alternates: [
    { label: 'Shorter hook', title: 'Golden Hour (hook version)', sections: [{ name: 'Chorus', lines: ['Golden hour, lift us up', 'Hands in the air, we begin once more'] }] },
  ],
  notes: 'Plain, singable imagery so the hook is memorable. The chorus repeats by design.',
  originalityNotes: 'Lines were written fresh for this brief; no existing lyric, quotation or named artist was used or imitated. This is not a verification of originality.',
  limitations: 'Originality has not been verified and must go through the originality assessment and rights review. No local-language proverbs were used; a native speaker should review before adding any.',
};

export const SAMPLE_COMPOSITION = {
  title: 'Golden Hour',
  tempoBpm: 106,
  timeSignature: '4/4',
  key: { tonic: 'G', mode: 'major' },
  rhythm: {
    feel: 'Relaxed, bouncing mid-tempo groove with syncopated guitar and percussion over a steady kick.',
    patterns: [
      { name: 'Log-drum bass figure', description: 'Syncopated, pitched bass hits that answer the kick on the off-beats.' },
      { name: 'Guitar interlock', description: 'Two bright guitar lines that interlock in a highlife-influenced, cascading figure.' },
    ],
    culturalInfluences: [
      { tradition: 'Ghanaian highlife', notes: 'Cascading, melodic guitar lines and horn-like countermelodies; used as a rhythmic and textural influence, not as a copy of any recording.' },
      { tradition: 'Amapiano', notes: 'Log-drum bass and spacious percussion in the low end.' },
    ],
  },
  instrumentation: [
    { name: 'Palm-wine style guitar', role: 'melody', notes: 'Bright, picked, with light delay' },
    { name: 'Log drum', role: 'bass', notes: 'Pitched, syncopated' },
    { name: 'Hand percussion', role: 'percussion', notes: 'Shakers and congas, light and busy' },
    { name: 'Warm pad', role: 'texture', notes: 'Sparse, behind the vocal' },
    { name: 'Backing vocals', role: 'vocal_support', notes: 'Airy stacked harmonies in the chorus' },
  ],
  structure: [
    { section: 'Intro', bars: 4, description: 'Guitar figure alone, then percussion enters' },
    { section: 'Verse 1', bars: 8, description: 'Sparse groove, vocal forward' },
    { section: 'Chorus', bars: 8, description: 'Full groove, stacked harmonies' },
    { section: 'Verse 2', bars: 8, description: 'Adds log-drum bass' },
    { section: 'Chorus', bars: 8, description: 'Full groove' },
    { section: 'Outro', bars: 4, description: 'Guitar figure and fade' },
  ],
  harmony: 'Mostly I-V-vi-IV in G major with a brief IV-ii turnaround before each chorus.',
  melody: 'Stepwise, singable hook that rises at the end of each chorus line.',
  mixNotes: 'Keep the low end clean for streaming; vocal and guitar sit clearly above the percussion.',
  generationPrompt: 'Uplifting contemporary Afro-fusion at about 106 BPM in G major: bright palm-wine style guitar interlock, syncopated log-drum bass, light hand percussion and a warm pad, with a highlife-influenced groove, a singable chorus with airy stacked harmonies, a clean modern low end, intro, two verses, two choruses and an outro.',
  durationSeconds: 30,
  vocals: { present: true, style: 'Warm lead with light backing harmonies' },
  instrumentalOnlyRecommended: false,
  culturalConsiderations: 'Highlife and Ghanaian rhythmic references are textural influences only. A person familiar with the tradition should review the rhythmic claims; nothing ceremonial or sacred is used.',
  limitations: 'Musical originality cannot be verified by this specification. The duration is a short demonstration length; a full single would be about 3 minutes.',
};

export const SAMPLE_VOCAL_DIRECTION = {
  vocalPresence: 'lead_and_backing',
  voiceIdentity: { mode: 'generic_voice', consentRecordId: null, rationale: 'No active voice consent was found, so a generic (non-identifying) voice is used. A persona voice would need a verified consent record.' },
  characteristics: { range: 'Comfortable mid range with an easy lift in the chorus', timbre: 'Warm, slightly breathy, close-miked', languageAndAccent: 'English, neutral accent', energy: 'Gentle at first, building to joyful' },
  delivery: {
    style: 'Conversational in the verses, open and sung in the chorus',
    emotionArc: [{ section: 'Verse 1', emotion: 'Quiet determination' }, { section: 'Chorus', emotion: 'Open joy' }, { section: 'Verse 2', emotion: 'Warm confidence' }],
    dynamics: 'Soft verses, full chorus, a little air on phrase ends',
    adlibsAndHarmonies: 'Light call-and-response ad-libs in the second verse; stacked thirds in the chorus',
  },
  performanceGuidance: ['Keep consonants soft on the hook so it floats over the guitar', 'Leave space after each chorus line for the percussion'],
  requiresHumanDecisions: ['If a persona voice is wanted, a voice consent record that permits AI synthesis must be recorded first.'],
  limitations: 'A generator may not follow detailed delivery notes closely; a human vocalist would be needed for fine control.',
};

export const SAMPLE_AUDIO_PRODUCER_PLAN = {
  summary: 'Generate two short variants for comparison, then light clean-up and a streaming master.',
  generationStrategy: { variants: 2, durationSeconds: 30, instrumentalOnly: false, rationale: 'Two variants give a real choice at low cost; 30 seconds is enough to judge hook, groove and mix.' },
  processingPlan: { mix: { highpassHz: 30, fadeOutSeconds: 2 }, masteringProfile: 'streaming_standard', deliveryFormats: ['convert_wav16', 'convert_mp3_320'] },
  qualityFocus: ['Loudness and true peak after mastering', 'No clipping or long silences', 'Hook audible within the first 30 seconds'],
  risks: ['Output is synthetic test audio when the provider is simulated', 'Provider commercial-use terms may be unknown'],
  requiresHumanDecisions: ['Accept the provider spend exposure when the plan is approved', 'Choose the preferred variant'],
  limitations: 'No stems are assumed. Prices come from the provider configuration, not from this proposal.',
};

/** A&R Director output in production-brief mode: the 1.0.0 concept fields plus productionBrief. */
export const withProductionBrief = <T extends object>(concept: T) => ({ ...concept, productionBrief: SAMPLE_PRODUCTION_BRIEF });

/** Production Quality Reviewer: a document-based opinion. It states it did not listen, and vocal intelligibility is not assessable. */
export const SAMPLE_QUALITY_OPINION = {
  listenedToAudio: false,
  basisStatement: 'This opinion is based on the written brief, the lyrics, the composition specification and the numbers measured by the technical checks. I did not listen to the audio.',
  overall: 'mixed',
  summary: 'The written plan serves the brief well, and the measurements are consistent across variants. Whether it sounds good cannot be judged from this material; a person must listen.',
  dimensions: [
    { dimension: 'brief_alignment', outcome: 'positive', basis: 'lyrics', rationale: 'The lyrics carry the hopeful, communal message in the brief with plain, singable imagery.', confidence: 0.7 },
    { dimension: 'arrangement_coherence', outcome: 'positive', basis: 'composition_spec', rationale: 'The specified structure moves from a sparse intro to full choruses with a clear outro; the bar counts are consistent with the tempo.', confidence: 0.6 },
    { dimension: 'vocal_intelligibility', outcome: 'not_assessed', basis: 'none', rationale: 'This depends on how the vocal sounds, which I cannot hear.', confidence: 0 },
    { dimension: 'production_consistency', outcome: 'mixed', basis: 'measurements', rationale: 'Loudness and duration are similar across variants; I cannot say how they differ in character.', confidence: 0.5 },
    { dimension: 'genre_suitability', outcome: 'positive', basis: 'composition_spec', rationale: 'The tempo, guitar interlock and log-drum bass fit the Afro-fusion and highlife-influenced direction in the brief.', confidence: 0.6 },
  ],
  limitations: 'I did not hear the audio. Stylistic and cultural judgement is that of a model and may be wrong. A person should listen before any decision.',
};
