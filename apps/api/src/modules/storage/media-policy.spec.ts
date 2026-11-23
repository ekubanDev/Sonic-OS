import { canonicalOf, checkDeclaration, judgeContent, looksLikeText } from './media-policy';

const MAX = 5 * 1024 ** 3;

describe('media policy', () => {
  describe('declaration checks', () => {
    it('accepts allowed types and normalises aliases', () => {
      expect(checkDeclaration('audio', 'audio/x-wav', 1000, MAX)).toEqual({ ok: true, canonical: 'wav' });
      expect(checkDeclaration('lyrics', 'text/plain; charset=utf-8', 10, MAX)).toEqual({ ok: true, canonical: 'text' });
    });
    it.each([
      ['audio', 'application/x-msdownload'],
      ['audio', 'text/html'],
      ['image', 'image/svg+xml'], // SVG can carry script: never accepted
      ['lyrics', 'application/pdf'],
      ['video', 'audio/wav'],
    ] as const)('rejects %s as %s', (kind, mime) => expect(checkDeclaration(kind, mime, 100, MAX).ok).toBe(false));
    it('enforces per-kind and global size ceilings', () => {
      expect(checkDeclaration('image', 'image/png', 51 * 1024 ** 2, MAX).ok).toBe(false);
      expect(checkDeclaration('audio', 'audio/wav', 1000, 500).ok).toBe(false);
      expect(checkDeclaration('audio', 'audio/wav', 0, MAX).ok).toBe(false);
      expect(checkDeclaration('audio', 'audio/wav', 1.5, MAX).ok).toBe(false);
    });
  });

  describe('content verdict (the client-declared type is never trusted)', () => {
    const head = Buffer.from('hello');
    it('requires the sniffed type to match the declared type', () => {
      expect(judgeContent('audio', 'wav', 'audio/vnd.wave', head)).toEqual({ ok: true, canonical: 'wav' });
      expect(judgeContent('audio', 'wav', 'image/png', head)).toMatchObject({ ok: false });
      expect(judgeContent('audio', 'wav', undefined, head)).toMatchObject({ ok: false, reason: expect.stringMatching(/could not be verified/) });
    });
    it('treats m4a/mp4/mov as one container family', () => {
      expect(judgeContent('audio', 'm4a', 'video/mp4', head).ok).toBe(true);
    });
    it('plain text must be UTF-8 without NUL and must not sniff as a binary format', () => {
      expect(judgeContent('lyrics', 'text', undefined, Buffer.from('Verse 1: añoranza ♪'))).toEqual({ ok: true, canonical: 'text' });
      expect(judgeContent('lyrics', 'text', undefined, Buffer.from([0x68, 0x00, 0x69]))).toMatchObject({ ok: false });
      expect(judgeContent('lyrics', 'text', 'application/pdf', Buffer.from('%PDF'))).toMatchObject({ ok: false });
      expect(judgeContent('lyrics', 'text', undefined, Buffer.from([0xff, 0xfe, 0xfd, 0x80]))).toMatchObject({ ok: false });
    });
    it('tolerates a multi-byte character cut by the sniff window', () => {
      expect(looksLikeText(Buffer.concat([Buffer.from('abc'), Buffer.from('é').subarray(0, 1)]))).toBe(true);
    });
  });

  it('canonicalOf ignores parameters and case', () => expect(canonicalOf('AUDIO/FLAC; foo=bar')).toBe('flac'));
});
