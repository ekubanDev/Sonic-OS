import type { AudioMeasurements } from './audio-analyzer';

/**
 * Deterministic technical checks (method `technical-checks/1.0.0`). Pure functions of measurements and thresholds:
 * the same inputs always give the same verdicts. These are MEASUREMENTS against stated thresholds, which is what
 * makes them different from an AI artistic opinion (a separate assessment kind with a separate vocabulary).
 */
export const TECHNICAL_CHECKS_VERSION = 'technical-checks/1.0.0';

export interface Thresholds {
  allowedCodecs: string[];
  minSampleRate: number;
  expectedChannels: number;
  /** Duration is acceptable within +/- this fraction of what was requested. */
  durationTolerance: number;
  integratedLufs: { warnBelow: number; warnAbove: number; failBelow: number; failAbove: number };
  truePeakDbtp: { warnAbove: number; failAbove: number };
  maxClippedSamples: { warn: number; fail: number };
  maxLeadingSilenceMs: { warn: number };
  maxSilenceRatio: { warn: number; fail: number };
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  allowedCodecs: ['pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'flac', 'mp3', 'aac'],
  minSampleRate: 44100,
  expectedChannels: 2,
  durationTolerance: 0.1,
  integratedLufs: { warnBelow: -20, warnAbove: -8, failBelow: -35, failAbove: -3 },
  truePeakDbtp: { warnAbove: -1, failAbove: 0.5 },
  maxClippedSamples: { warn: 1, fail: 50 },
  maxLeadingSilenceMs: { warn: 2000 },
  maxSilenceRatio: { warn: 0.2, fail: 0.5 },
};

export interface CheckResult {
  check: string;
  outcome: 'pass' | 'warn' | 'fail';
  measured: number | string | null;
  threshold: string;
  message: string;
}

export interface TechnicalExpectations {
  requestedDurationMs: number;
  /** How many outputs were requested and how many arrived. */
  expectedOutputs: number;
  deliveredOutputs: number;
}

export function runTechnicalChecks(m: AudioMeasurements, e: TechnicalExpectations, t: Thresholds = DEFAULT_THRESHOLDS, checksumMatches = true): { overall: 'pass' | 'warn' | 'fail'; checks: CheckResult[] } {
  const checks: CheckResult[] = [];
  const add = (check: string, outcome: CheckResult['outcome'], measured: CheckResult['measured'], threshold: string, message: string) => checks.push({ check, outcome, measured, threshold, message });

  // A job-level fact, not a property of this file: if some variants failed but this one exists, it is still judged on its own merits.
  // It fails only when NOTHING was delivered, and warns when fewer outputs arrived than were requested.
  add('outputs_present', e.deliveredOutputs >= e.expectedOutputs ? 'pass' : e.deliveredOutputs > 0 ? 'warn' : 'fail', e.deliveredOutputs, `>= ${e.expectedOutputs}`,
    e.deliveredOutputs >= e.expectedOutputs ? 'All requested outputs were delivered' : `Only ${e.deliveredOutputs} of ${e.expectedOutputs} requested outputs were delivered`);
  add('file_integrity', checksumMatches ? 'pass' : 'fail', checksumMatches ? 'match' : 'mismatch', 'recomputed SHA-256 equals the stored checksum', checksumMatches ? 'Checksum verified' : 'The file does not match its recorded checksum');
  add('valid_format', t.allowedCodecs.includes(m.codec) ? 'pass' : 'fail', m.codec, t.allowedCodecs.join(', '), t.allowedCodecs.includes(m.codec) ? `Codec ${m.codec} is accepted` : `Codec ${m.codec} is not an accepted delivery codec`);

  const dev = Math.abs(m.durationMs - e.requestedDurationMs) / Math.max(1, e.requestedDurationMs);
  add('expected_duration', dev <= t.durationTolerance ? 'pass' : 'warn', m.durationMs, `${e.requestedDurationMs} ms +/- ${Math.round(t.durationTolerance * 100)}%`,
    dev <= t.durationTolerance ? 'Duration is as requested' : `Duration differs from the request by ${(dev * 100).toFixed(1)}%`);
  add('sample_rate', m.sampleRate >= t.minSampleRate ? 'pass' : 'warn', m.sampleRate, `>= ${t.minSampleRate} Hz`, m.sampleRate >= t.minSampleRate ? 'Sample rate is adequate' : 'Sample rate is below the delivery minimum');
  add('channels', m.channels === t.expectedChannels ? 'pass' : 'warn', m.channels, `${t.expectedChannels}`, m.channels === t.expectedChannels ? 'Channel count is as expected' : `Expected ${t.expectedChannels} channels, found ${m.channels}`);

  const L = t.integratedLufs;
  if (m.integratedLufs === null) add('loudness_range', 'fail', null, `${L.failBelow}..${L.failAbove} LUFS`, 'Loudness could not be measured (the file may be silent)');
  else {
    const o = m.integratedLufs < L.failBelow || m.integratedLufs > L.failAbove ? 'fail' : m.integratedLufs < L.warnBelow || m.integratedLufs > L.warnAbove ? 'warn' : 'pass';
    add('loudness_range', o, m.integratedLufs, `${L.warnBelow}..${L.warnAbove} LUFS`, `Integrated loudness is ${m.integratedLufs} LUFS`);
  }
  if (m.truePeakDbtp === null) add('true_peak', 'warn', null, `<= ${t.truePeakDbtp.warnAbove} dBTP`, 'True peak could not be measured');
  else add('true_peak', m.truePeakDbtp > t.truePeakDbtp.failAbove ? 'fail' : m.truePeakDbtp > t.truePeakDbtp.warnAbove ? 'warn' : 'pass', m.truePeakDbtp, `<= ${t.truePeakDbtp.warnAbove} dBTP`, `True peak is ${m.truePeakDbtp} dBTP`);

  add('clipping', m.clippedSamples >= t.maxClippedSamples.fail ? 'fail' : m.clippedSamples >= t.maxClippedSamples.warn ? 'warn' : 'pass', m.clippedSamples, `< ${t.maxClippedSamples.warn} samples at full scale`,
    m.clippedSamples === 0 ? 'No samples at full scale' : `${m.clippedSamples} samples sit at full scale (heuristic: samples at the file's peak when it reaches full scale)`);

  const ratio = m.silenceTotalMs / Math.max(1, m.durationMs);
  add('silence', ratio >= t.maxSilenceRatio.fail ? 'fail' : ratio >= t.maxSilenceRatio.warn || m.silenceLeadingMs > t.maxLeadingSilenceMs.warn ? 'warn' : 'pass', `${(ratio * 100).toFixed(1)}%`,
    `< ${t.maxSilenceRatio.warn * 100}% silent; leading <= ${t.maxLeadingSilenceMs.warn} ms`, `${m.silenceTotalMs} ms silent in total, ${m.silenceLeadingMs} ms at the start`);

  const overall = checks.some((c) => c.outcome === 'fail') ? 'fail' : checks.some((c) => c.outcome === 'warn') ? 'warn' : 'pass';
  return { overall, checks };
}
