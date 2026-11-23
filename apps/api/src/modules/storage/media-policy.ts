/**
 * Upload policy: which file types and sizes are acceptable for each kind of
 * asset, and how content is verified. Pure and unit-tested.
 *
 * The CLIENT-declared type is never trusted: the server sniffs the stored
 * bytes (magic numbers) and requires the result to agree with what was declared
 * and with what the asset kind allows.
 */
export type AssetKind = 'audio' | 'stem' | 'video' | 'image' | 'lyrics' | 'document' | 'other';
export type Canonical = 'wav' | 'mp3' | 'flac' | 'ogg' | 'm4a' | 'aac' | 'mp4' | 'mov' | 'webm' | 'png' | 'jpeg' | 'webp' | 'pdf' | 'text';

const ALIASES: Record<string, Canonical> = {
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/vnd.wave': 'wav',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
  'audio/flac': 'flac', 'audio/x-flac': 'flac',
  'audio/ogg': 'ogg', 'application/ogg': 'ogg',
  'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/m4a': 'm4a',
  'audio/aac': 'aac',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp',
  'application/pdf': 'pdf', 'text/plain': 'text',
};

export const CANONICAL_MIME: Record<Canonical, string> = {
  wav: 'audio/wav', mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp',
  pdf: 'application/pdf', text: 'text/plain',
};

const MB = 1024 * 1024;
export const KIND_POLICY: Record<AssetKind, { allowed: Canonical[]; maxBytes: number }> = {
  audio: { allowed: ['wav', 'mp3', 'flac', 'ogg', 'm4a', 'aac'], maxBytes: 500 * MB },
  stem: { allowed: ['wav', 'mp3', 'flac', 'ogg', 'm4a', 'aac'], maxBytes: 500 * MB },
  video: { allowed: ['mp4', 'mov', 'webm'], maxBytes: 5 * 1024 * MB },
  image: { allowed: ['png', 'jpeg', 'webp'], maxBytes: 50 * MB },
  lyrics: { allowed: ['text'], maxBytes: 2 * MB },
  document: { allowed: ['pdf', 'text'], maxBytes: 100 * MB },
  other: { allowed: ['pdf', 'text', 'png', 'jpeg'], maxBytes: 100 * MB },
};

export function canonicalOf(mime: string | undefined | null): Canonical | null {
  return mime ? ALIASES[mime.toLowerCase().split(';')[0].trim()] ?? null : null;
}

export type DeclarationCheck = { ok: true; canonical: Canonical } | { ok: false; reason: string };

/** Pre-upload validation of what the client says it will upload. */
export function checkDeclaration(kind: AssetKind, mime: string, size: number, globalMax: number): DeclarationCheck {
  const canonical = canonicalOf(mime);
  const policy = KIND_POLICY[kind];
  if (!canonical || !policy.allowed.includes(canonical)) return { ok: false, reason: `File type "${mime.slice(0, 60)}" is not allowed for ${kind} assets` };
  if (!Number.isInteger(size) || size <= 0) return { ok: false, reason: 'File size must be a positive integer' };
  if (size > Math.min(policy.maxBytes, globalMax)) return { ok: false, reason: `File exceeds the ${Math.floor(Math.min(policy.maxBytes, globalMax) / MB)} MB limit for ${kind} assets` };
  return { ok: true, canonical };
}

/** Plain-text check on the first bytes: valid UTF-8, no NUL (a NUL means binary masquerading as text). */
export function looksLikeText(head: Buffer): boolean {
  if (head.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(head);
    return true;
  } catch {
    // A multi-byte character may be cut by the 4 KB window: tolerate a truncated tail only.
    for (let cut = 1; cut <= 3 && cut < head.length; cut++) {
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, head.length - cut));
        return true;
      } catch { /* keep trimming */ }
    }
    return false;
  }
}

export type ContentVerdict = { ok: true; canonical: Canonical } | { ok: false; reason: string };

/** Post-upload verdict: sniffed content type must equal the declared one and be allowed for the kind. */
export function judgeContent(kind: AssetKind, declared: Canonical, sniffedMime: string | undefined, head: Buffer): ContentVerdict {
  if (declared === 'text') {
    if (sniffedMime) return { ok: false, reason: `Content is ${sniffedMime}, not plain text` };
    return looksLikeText(head) ? { ok: true, canonical: 'text' } : { ok: false, reason: 'Content is not valid UTF-8 text' };
  }
  const detected = canonicalOf(sniffedMime);
  if (!detected) return { ok: false, reason: `Content type could not be verified as ${CANONICAL_MIME[declared]}` };
  if (detected !== declared) {
    // mp4-family containers: m4a audio and mp4/mov video share magic numbers; treat as the same family only for audio/mp4 vs video/mp4.
    const family = new Set<Canonical>(['m4a', 'mp4', 'mov']);
    if (!(family.has(detected) && family.has(declared))) return { ok: false, reason: `Content is ${CANONICAL_MIME[detected]} but ${CANONICAL_MIME[declared]} was declared` };
  }
  if (!KIND_POLICY[kind].allowed.includes(declared)) return { ok: false, reason: `Type not allowed for ${kind} assets` };
  return { ok: true, canonical: declared };
}
