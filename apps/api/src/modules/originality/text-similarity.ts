/**
 * Lyric similarity: word 3-gram shingles compared with Jaccard similarity and
 * containment (what fraction of A's shingles also occur in B). Containment
 * catches a short copied passage inside a longer text, which plain Jaccard
 * dilutes. Method id: "shingle-jaccard-containment" v1.
 *
 * Honest limits (surface these to users): it finds verbatim and lightly edited
 * copying; it does NOT detect translation, paraphrase, melody or rhythm
 * similarity, and it only compares against the corpora it was given.
 */
export const LYRICS_METHOD = 'lyrics_similarity';
export const LYRICS_METHOD_VERSION = 'shingle-jaccard-containment/1';
export const SHINGLE_SIZE = 3;
export const MIN_TOKENS = 12;           // shorter texts are too short to judge
export const HIGH_THRESHOLD = 0.8;
export const MODERATE_THRESHOLD = 0.5;

export function tokenize(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

export function shingles(tokens: string[], n = SHINGLE_SIZE): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n <= tokens.length; i++) out.add(tokens.slice(i, i + n).join(' '));
  return out;
}

export interface Similarity {
  jaccard: number;
  containmentOfA: number;
  score: number;
  tooShort: boolean;
}

export function compareTexts(a: string, b: string): Similarity {
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length < MIN_TOKENS || tb.length < MIN_TOKENS) return { jaccard: 0, containmentOfA: 0, score: 0, tooShort: true };
  const sa = shingles(ta);
  const sb = shingles(tb);
  let shared = 0;
  for (const s of sa) if (sb.has(s)) shared++;
  const union = sa.size + sb.size - shared;
  const jaccard = union === 0 ? 0 : shared / union;
  const containmentOfA = sa.size === 0 ? 0 : shared / sa.size;
  const round = (n: number) => Math.round(n * 10000) / 10000;
  return { jaccard: round(jaccard), containmentOfA: round(containmentOfA), score: round(Math.max(jaccard, containmentOfA)), tooShort: false };
}

export function lyricFinding(score: number): 'high_similarity' | 'moderate_similarity' | 'no_match_found_in_corpus' {
  if (score >= HIGH_THRESHOLD) return 'high_similarity';
  if (score >= MODERATE_THRESHOLD) return 'moderate_similarity';
  return 'no_match_found_in_corpus';
}
