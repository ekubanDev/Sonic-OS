import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { AudioToolError, FfmpegRunner } from './ffmpeg-runner';

/** What was measured. Columns mirror audio_analysis. Numbers are rounded to 2 decimals (as stored). */
export interface AudioMeasurements {
  container: string;
  codec: string;
  durationMs: number;
  sampleRate: number;
  channels: number;
  bitDepth: number | null;
  integratedLufs: number | null;
  loudnessRangeLu: number | null;
  truePeakDbtp: number | null;
  samplePeakDbfs: number | null;
  clippedSamples: number;
  silenceLeadingMs: number;
  silenceTrailingMs: number;
  silenceTotalMs: number;
  waveformPeaks: number[];
  sha256: string;
}

export const ANALYZER = { name: 'ffmpeg-ebur128-astats-silencedetect', silenceThresholdDb: -50, silenceMinSeconds: 0.3, clipPeakDbfs: -0.1, waveformBuckets: 200 } as const;

const num = (s: string | undefined): number | null => {
  if (s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;   // -inf / nan (silence) become null: "no measurable level"
};

/** Pure parsers over ffmpeg's log text. Unit-tested against captured real output. */
export function parseEbur128(log: string): { integratedLufs: number | null; loudnessRangeLu: number | null; truePeakDbtp: number | null } {
  const summary = log.slice(log.lastIndexOf('Summary:'));
  // EBU R128's absolute gate is -70 LUFS: digital silence reports exactly -70, which means "no measurable programme",
  // not a loudness. Report it as unmeasurable instead of a number a check could mistake for real.
  const lufs = num(/I:\s+(-?[\d.]+|-?inf)\s+LUFS/.exec(summary)?.[1]);
  return {
    integratedLufs: lufs !== null && lufs <= -70 ? null : lufs,
    loudnessRangeLu: num(/LRA:\s+(-?[\d.]+)\s+LU/.exec(summary)?.[1]),
    truePeakDbtp: num(/True peak:\s+Peak:\s+(-?[\d.]+|-?inf)\s+dBFS/.exec(summary)?.[1]),
  };
}

/** The LAST "Overall" block of astats (the whole file), not the per-channel ones. */
export function parseAstats(log: string): { samplePeakDbfs: number | null; peakCount: number } {
  const overall = log.slice(log.lastIndexOf('Overall'));
  return { samplePeakDbfs: num(/Peak level dB:\s+(-?[\d.]+|-?inf)/.exec(overall)?.[1]), peakCount: Math.round(Number(/Peak count:\s+([\d.]+)/.exec(overall)?.[1] ?? 0)) };
}

export function parseSilence(log: string, durationMs: number): { leadingMs: number; trailingMs: number; totalMs: number } {
  const ranges: { start: number; end: number }[] = [];
  let start: number | null = null;
  for (const m of log.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
    const t = Number(m[2]) * 1000;
    if (m[1] === 'start') start = Math.max(0, t);
    else if (start !== null) { ranges.push({ start, end: Math.min(durationMs, t) }); start = null; }
  }
  if (start !== null) ranges.push({ start, end: durationMs });      // ended while still silent
  const total = ranges.reduce((n, r) => n + Math.max(0, r.end - r.start), 0);
  const first = ranges[0];
  const last = ranges[ranges.length - 1];
  return {
    leadingMs: first && first.start < 50 ? Math.round(first.end - first.start) : 0,
    trailingMs: last && durationMs - last.end < 50 ? Math.round(last.end - last.start) : 0,
    totalMs: Math.round(total),
  };
}

/** Max-abs per bucket, normalised 0..1, 2 decimals: enough for a waveform preview. */
export function waveformFrom(samples: Float32Array, buckets: number): number[] {
  if (samples.length === 0) return [];
  const size = Math.max(1, Math.ceil(samples.length / buckets));
  const out: number[] = [];
  for (let i = 0; i < samples.length; i += size) {
    let peak = 0;
    for (let j = i; j < Math.min(samples.length, i + size); j++) peak = Math.max(peak, Math.abs(samples[j]));
    out.push(Math.round(Math.min(1, peak) * 100) / 100);
  }
  return out;
}

/** Inspects one audio file: format, duration, sample rate, loudness, peaks, clipping, silence, waveform, checksum. */
export class AudioAnalyzer {
  constructor(private readonly ffmpeg: FfmpegRunner, private readonly maxInputBytes: number) {}

  async analyze(path: string): Promise<AudioMeasurements> {
    const bytes = await readFile(path);
    if (bytes.length > this.maxInputBytes) throw new AudioToolError(`File is ${bytes.length} bytes; the limit is ${this.maxInputBytes}`, 'too_large');
    const sha256 = createHash('sha256').update(bytes).digest('hex');

    const probe = (await this.ffmpeg.probe(path)) as { streams?: Record<string, string | number>[]; format?: Record<string, string> };
    const audio = probe.streams?.find((s) => s.codec_type === 'audio');
    if (!audio) throw new AudioToolError('The file has no audio stream', 'invalid_media');
    const durationMs = Math.round(Number(probe.format?.duration ?? audio.duration ?? 0) * 1000);
    if (!(durationMs > 0)) throw new AudioToolError('The file has no measurable duration', 'invalid_media');

    const log = await this.ffmpeg.filterLog(path, `ebur128=peak=true:framelog=quiet,astats=metadata=0:reset=0,silencedetect=noise=${ANALYZER.silenceThresholdDb}dB:d=${ANALYZER.silenceMinSeconds}`);
    const loud = parseEbur128(log);
    const stats = parseAstats(log);
    const silence = parseSilence(log, durationMs);
    // Clipping = samples sitting AT the file's peak when that peak is at (or above) full scale. A heuristic, and labelled as such.
    const clipped = stats.samplePeakDbfs !== null && stats.samplePeakDbfs >= ANALYZER.clipPeakDbfs ? stats.peakCount : 0;

    const sampleRate = Number(audio.sample_rate);
    const peaks = waveformFrom(await this.ffmpeg.decodeMono(path, 4000, 64 << 20), ANALYZER.waveformBuckets);
    return {
      container: String(probe.format?.format_name ?? 'unknown'), codec: String(audio.codec_name), durationMs, sampleRate, channels: Number(audio.channels),
      bitDepth: Number(audio.bits_per_sample) > 0 ? Number(audio.bits_per_sample) : null,
      ...loud, samplePeakDbfs: stats.samplePeakDbfs, clippedSamples: clipped,
      silenceLeadingMs: silence.leadingMs, silenceTrailingMs: silence.trailingMs, silenceTotalMs: silence.totalMs, waveformPeaks: peaks, sha256,
    };
  }
}
