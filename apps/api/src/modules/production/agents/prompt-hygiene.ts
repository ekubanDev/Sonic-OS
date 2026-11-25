/**
 * Originality hygiene for text that will steer a music generator or become lyrics.
 *
 * This is a HEURISTIC SCREEN, not a proof of originality and not a legal check. It catches the common, explicit ways a
 * prompt asks for imitation ("in the style of <Name>", "sounds like <Name>", "cover of …") and external references
 * (URLs, e-mail addresses) that have no place in a generation prompt. It cannot detect copied lyrics or a melody that
 * resembles an existing work; that is what the originality assessment and rights review are for, and neither is
 * claimed to be conclusive either.
 */

/** Genre, instrument and tradition words that are legitimately capitalised and are NOT a person or act. */
const NOT_A_NAME = new Set([
  'afrobeat', 'afrobeats', 'afro', 'afrofusion', 'afro-fusion', 'highlife', 'hiplife', 'azonto', 'amapiano', 'gospel', 'jazz', 'blues', 'soul', 'funk', 'rock', 'pop', 'reggae', 'dancehall',
  'hip-hop', 'hiphop', 'rap', 'r&b', 'rnb', 'house', 'techno', 'disco', 'folk', 'country', 'classical', 'baroque', 'latin', 'salsa', 'samba', 'bossa', 'gqom', 'kwaito', 'palm-wine', 'palmwine',
  'ghanaian', 'nigerian', 'west', 'african', 'south', 'east', 'north', 'caribbean', 'brazilian', 'cuban', 'jamaican', 'kpanlogo', 'gahu', 'adowa', 'agbadza', 'borborbor', 'gyil', 'djembe',
  'the', 'a', 'an', 'classic', 'modern', 'contemporary', 'traditional', 'early', 'late', 'golden', 'era', 'music', 'style', 'sound', 'vibe', 'feel', 'sixties', 'seventies', 'eighties', 'nineties',
]);

// Two steps so the trigger phrase is case-insensitive ("Sounds like…" starting a sentence) while the NAME that follows
// must still start with a capital letter. (A single case-insensitive regex would treat every following word as a name.)
const TRIGGER_PHRASE = /\b(?:in the style of|in the vein of|in the manner of|sounds? (?:exactly |just )?like|(?:sing|sung|play|rap|perform|write|compose)s? (?:it )?(?:exactly |just )?like|sound-?alike|reminiscent of|imitat(?:e|es|ing|ion of)|clones? of|copy of|cover of|covers? by|a la|à la|channel(?:l?ing)?|emulat(?:e|es|ing)|mimic(?:s|king)?)\b/giu;
const NAME_AFTER = /^\s+((?:[A-ZÀ-Ý][\p{L}'’.-]*)(?:\s+(?:[A-ZÀ-Ý][\p{L}'’.-]*|&|and|the|of)){0,3})/u;
const URL_OR_EMAIL = /(https?:\/\/|www\.)\S+|\b[\w.+-]+@[\w-]+\.[\w.-]+\b/gi;

export interface HygieneFinding {
  kind: 'imitation_request' | 'external_reference';
  excerpt: string;
}

export function hygieneFindings(text: string): HygieneFinding[] {
  const out: HygieneFinding[] = [];
  for (const m of text.matchAll(TRIGGER_PHRASE)) {
    const after = NAME_AFTER.exec(text.slice((m.index ?? 0) + m[0].length));
    if (!after) continue;
    const subject = after[1].trim();
    const words = subject.split(/\s+/).map((w) => w.toLowerCase().replace(/[.,;:!?)"']+$/g, ''));
    // Skip when the capitalised words are all genre/tradition words ("in the style of Ghanaian Highlife").
    if (words.every((w) => NOT_A_NAME.has(w) || w === 'and' || w === '&' || w === 'of' || w === 'the')) continue;
    out.push({ kind: 'imitation_request', excerpt: `${m[0]} ${subject}`.slice(0, 80) });
  }
  for (const m of text.matchAll(URL_OR_EMAIL)) out.push({ kind: 'external_reference', excerpt: m[0].slice(0, 80) });
  return out;
}

export function hygieneViolations(label: string, text: string): string[] {
  return hygieneFindings(text).map((f) =>
    f.kind === 'imitation_request'
      ? `${label} asks for imitation of a named artist or work ("${f.excerpt}"). Describe the musical qualities you want (tempo, instruments, mood, tradition) instead of naming who to sound like.`
      : `${label} contains an external reference ("${f.excerpt}"); remove links and e-mail addresses.`);
}
