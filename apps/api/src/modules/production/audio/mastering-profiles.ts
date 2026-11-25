/**
 * Mastering and delivery profiles. Pure data + pure builders: the ffmpeg arguments are assembled from a closed,
 * validated set (never from free text), so a profile key or parameter cannot inject an option.
 */
export interface MasteringProfile {
  key: string;
  kind: 'master' | 'convert';
  description: string;
  /** Loudness targets (kind 'master'). */
  targetLufs?: number;
  truePeakDbtp?: number;
  loudnessRange?: number;
  output: { format: 'wav' | 'flac' | 'mp3'; bitDepth?: 16 | 24; mp3Kbps?: number };
}

export const MASTERING_PROFILES: Record<string, MasteringProfile> = {
  streaming_standard: { key: 'streaming_standard', kind: 'master', description: 'Streaming delivery: -14 LUFS integrated, -1.0 dBTP true peak', targetLufs: -14, truePeakDbtp: -1, loudnessRange: 11, output: { format: 'wav', bitDepth: 24 } },
  streaming_quiet: { key: 'streaming_quiet', kind: 'master', description: 'Dynamic streaming master: -16 LUFS, -1.0 dBTP', targetLufs: -16, truePeakDbtp: -1, loudnessRange: 14, output: { format: 'wav', bitDepth: 24 } },
  broadcast_r128: { key: 'broadcast_r128', kind: 'master', description: 'EBU R128 broadcast: -23 LUFS, -1.0 dBTP', targetLufs: -23, truePeakDbtp: -1, loudnessRange: 15, output: { format: 'wav', bitDepth: 24 } },
  convert_wav16: { key: 'convert_wav16', kind: 'convert', description: 'Lossless 16-bit WAV (no level change)', output: { format: 'wav', bitDepth: 16 } },
  convert_flac: { key: 'convert_flac', kind: 'convert', description: 'Lossless FLAC (no level change)', output: { format: 'flac', bitDepth: 24 } },
  convert_mp3_320: { key: 'convert_mp3_320', kind: 'convert', description: 'MP3 320 kbps (lossy preview/delivery copy)', output: { format: 'mp3', mp3Kbps: 320 } },
};

export function profileOrThrow(key: string): MasteringProfile {
  const p = MASTERING_PROFILES[key];
  if (!p) throw new Error(`Unknown mastering profile "${key}"`);
  return p;
}

export interface LoudnormMeasurement {
  input_i: number; input_tp: number; input_lra: number; input_thresh: number; target_offset: number;
}

/** Second-pass loudnorm filter using the first pass's measurements (linear mode where ffmpeg allows it). */
export function loudnormFilter(p: MasteringProfile, m: LoudnormMeasurement, sampleRate: number): string {
  return `loudnorm=I=${p.targetLufs}:TP=${p.truePeakDbtp}:LRA=${p.loudnessRange}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true,aresample=${sampleRate}`;
}

export function loudnormMeasureFilter(p: MasteringProfile): string {
  return `loudnorm=I=${p.targetLufs}:TP=${p.truePeakDbtp}:LRA=${p.loudnessRange}:print_format=json`;
}

/** Extracts the JSON block loudnorm prints at the end of its log. */
export function parseLoudnorm(log: string): LoudnormMeasurement {
  const end = log.lastIndexOf('}');
  const start = log.lastIndexOf('{', end);
  if (start < 0 || end < 0) throw new Error('loudnorm printed no measurement');
  const j = JSON.parse(log.slice(start, end + 1)) as Record<string, string>;
  const m = { input_i: Number(j.input_i), input_tp: Number(j.input_tp), input_lra: Number(j.input_lra), input_thresh: Number(j.input_thresh), target_offset: Number(j.target_offset) };
  if (Object.values(m).some((v) => !Number.isFinite(v))) throw new Error('loudnorm measured silence or an unmeasurable level');
  return m;
}

export function outputArgs(p: MasteringProfile): { args: string[]; extension: string; mime: string } {
  const o = p.output;
  if (o.format === 'wav') return { args: ['-c:a', o.bitDepth === 16 ? 'pcm_s16le' : 'pcm_s24le', '-f', 'wav'], extension: 'wav', mime: 'audio/wav' };
  if (o.format === 'flac') return { args: ['-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', '-f', 'flac'], extension: 'flac', mime: 'audio/flac' };
  return { args: ['-c:a', 'libmp3lame', '-b:a', `${o.mp3Kbps ?? 320}k`, '-f', 'mp3'], extension: 'mp3', mime: 'audio/mpeg' };
}

/** Mixing parameters: a closed, range-checked set. Unknown keys and out-of-range values are refused. */
export interface MixParams {
  gainDb?: number;
  highpassHz?: number;
  lowpassHz?: number;
  fadeInSeconds?: number;
  fadeOutSeconds?: number;
  trimSilence?: boolean;
}
const MIX_LIMITS: Record<Exclude<keyof MixParams, 'trimSilence'>, [number, number]> = {
  gainDb: [-24, 12], highpassHz: [20, 500], lowpassHz: [2000, 20000], fadeInSeconds: [0, 30], fadeOutSeconds: [0, 30],
};

/** Builds the audio filter for a mix. `durationSeconds` is needed to place a fade-out. Throws on invalid input. */
export function buildMixFilter(params: MixParams, durationSeconds: number): string {
  const allowed = new Set([...Object.keys(MIX_LIMITS), 'trimSilence']);
  for (const k of Object.keys(params)) if (!allowed.has(k)) throw new Error(`Unknown mix parameter "${k}"`);
  const parts: string[] = [];
  const val = (k: keyof typeof MIX_LIMITS): number | undefined => {
    const v = params[k];
    if (v === undefined) return undefined;
    const [lo, hi] = MIX_LIMITS[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new Error(`${k} must be a number between ${lo} and ${hi}`);
    return v;
  };
  if (params.trimSilence) parts.push('silenceremove=start_periods=1:start_threshold=-50dB:start_duration=0.1,areverse,silenceremove=start_periods=1:start_threshold=-50dB:start_duration=0.1,areverse');
  const hp = val('highpassHz'); if (hp !== undefined) parts.push(`highpass=f=${hp}`);
  const lp = val('lowpassHz'); if (lp !== undefined) parts.push(`lowpass=f=${lp}`);
  const g = val('gainDb'); if (g !== undefined) parts.push(`volume=${g}dB`);
  const fi = val('fadeInSeconds'); if (fi) parts.push(`afade=t=in:st=0:d=${fi}`);
  const fo = val('fadeOutSeconds');
  if (fo) {
    if (fo >= durationSeconds) throw new Error('fadeOutSeconds must be shorter than the track');
    parts.push(`afade=t=out:st=${Math.max(0, durationSeconds - fo).toFixed(3)}:d=${fo}`);
  }
  if (parts.length === 0) throw new Error('A mix needs at least one change');
  return parts.join(',');
}
