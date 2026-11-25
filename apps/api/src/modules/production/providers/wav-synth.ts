import { createHash } from 'node:crypto';

/**
 * Deterministic synthetic audio for the SIMULATED provider and for tests. It is a few sine voices with an
 * envelope, derived from a seed: the same seed always yields byte-identical output. It is NOT music generation and
 * the WAV says so in its metadata chunk, so a simulated file cannot be mistaken for a real generation later.
 */
export interface SynthOptions {
  seedText: string;
  seconds: number;
  sampleRate?: number;
  channels?: 1 | 2;
  /** 'full' | 'vocal' | 'instrumental' changes which voices are present (used to make delivered stems add up to the mix). */
  voices?: 'full' | 'vocal' | 'instrumental';
  /** Peak amplitude 0..1 (default 0.35). Values >1 produce hard-clipped output (for clipping tests). */
  amplitude?: number;
  /** Leading silence in seconds (for silence-detection tests). */
  leadingSilence?: number;
  trailingSilence?: number;
}

const NOTE_RATIOS = [1, 9 / 8, 5 / 4, 3 / 2, 5 / 3];

export function synthPcm(o: SynthOptions): { samples: Int16Array; sampleRate: number; channels: number } {
  const sampleRate = o.sampleRate ?? 44100;
  const channels = o.channels ?? 2;
  const total = Math.floor(o.seconds * sampleRate);
  const h = createHash('sha256').update(o.seedText).digest();
  const base = 110 * 2 ** ((h[0] % 12) / 12);           // root note 110-220 Hz
  const tempo = 80 + (h[1] % 60);                          // 80-139 bpm
  const beat = Math.floor((60 / tempo) * sampleRate);
  const amp = o.amplitude ?? 0.35;
  const lead = Math.floor((o.leadingSilence ?? 0) * sampleRate);
  const trail = Math.floor((o.trailingSilence ?? 0) * sampleRate);
  const out = new Int16Array(total * channels);
  const voices = o.voices ?? 'full';
  for (let i = lead; i < total - trail; i++) {
    const n = Math.floor((i - lead) / beat);
    const pos = ((i - lead) % beat) / beat;
    const env = Math.min(1, pos * 20) * Math.exp(-pos * 2.2);
    const f = base * NOTE_RATIOS[(n + (h[2] % 5)) % NOTE_RATIOS.length];
    const t = i / sampleRate;
    const bass = voices !== 'vocal' ? Math.sin(2 * Math.PI * (base / 2) * t) * 0.5 : 0;
    const chord = voices !== 'vocal' ? Math.sin(2 * Math.PI * f * 2 * t) * 0.3 : 0;
    const lead1 = voices !== 'instrumental' ? Math.sin(2 * Math.PI * f * 4 * t + 2 * Math.sin(2 * Math.PI * 5 * t)) * 0.5 : 0;
    const mono = (bass + chord) * (0.6 + 0.4 * env) + lead1 * env;
    for (let c = 0; c < channels; c++) {
      const pan = channels === 2 ? (c === 0 ? 0.9 : 1.0) : 1;
      const v = Math.max(-1, Math.min(1, mono * amp * pan));
      out[i * channels + c] = Math.round(v * 32767);
    }
  }
  return { samples: out, sampleRate, channels };
}

function chunk(id: string, body: Buffer): Buffer {
  const pad = body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0);
  const head = Buffer.alloc(8);
  head.write(id, 0, 'ascii');
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body, pad]);
}

/** Encodes 16-bit PCM as WAV with a LIST/INFO chunk carrying the given tags (ISFT software, ICMT comment…). */
export function encodeWav(pcm: { samples: Int16Array; sampleRate: number; channels: number }, tags: Record<string, string> = {}): Buffer {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0);
  fmt.writeUInt16LE(pcm.channels, 2);
  fmt.writeUInt32LE(pcm.sampleRate, 4);
  fmt.writeUInt32LE(pcm.sampleRate * pcm.channels * 2, 8);
  fmt.writeUInt16LE(pcm.channels * 2, 12);
  fmt.writeUInt16LE(16, 14);
  const data = Buffer.from(pcm.samples.buffer, pcm.samples.byteOffset, pcm.samples.byteLength);
  const info = Object.entries(tags).map(([k, v]) => chunk(k, Buffer.from(`${v}\0`, 'latin1')));
  const list = info.length ? chunk('LIST', Buffer.concat([Buffer.from('INFO', 'ascii'), ...info])) : Buffer.alloc(0);
  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), chunk('fmt ', fmt), list, chunk('data', data)]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(body.length, 4);
  return Buffer.concat([riff, body]);
}

export const SIMULATION_TAGS = {
  ISFT: 'SONIC simulated provider',
  ICMT: 'SIMULATED synthetic test audio - NOT real music generation',
} as const;

/** One-call helper: synthetic WAV bytes, labelled as simulated. */
export function synthWav(o: SynthOptions, labelled = true): Buffer {
  return encodeWav(synthPcm(o), labelled ? { ...SIMULATION_TAGS } : {});
}
