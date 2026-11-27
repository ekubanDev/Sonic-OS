import type { AudioMeasurements } from './audio-analyzer';
import { DEFAULT_THRESHOLDS, runTechnicalChecks, TECHNICAL_CHECKS_VERSION } from './quality-checks';

const good: AudioMeasurements = {
  container: 'wav', codec: 'pcm_s16le', durationMs: 30_000, sampleRate: 44100, channels: 2, bitDepth: 16, integratedLufs: -14, loudnessRangeLu: 6, truePeakDbtp: -2,
  samplePeakDbfs: -2.5, clippedSamples: 0, silenceLeadingMs: 100, silenceTrailingMs: 200, silenceTotalMs: 300, waveformPeaks: [], sha256: 'x',
};
const expect30 = { requestedDurationMs: 30_000, expectedOutputs: 2, deliveredOutputs: 2 };
const outcomeOf = (r: ReturnType<typeof runTechnicalChecks>, check: string) => r.checks.find((c) => c.check === check)!.outcome;

describe('technical quality checks', () => {
  it('passes a clean file, with a stated threshold for every check', () => {
    const r = runTechnicalChecks(good, expect30);
    expect(r.overall).toBe('pass');
    expect(r.checks.map((c) => c.check)).toEqual(['outputs_present', 'file_integrity', 'valid_format', 'expected_duration', 'sample_rate', 'channels', 'loudness_range', 'true_peak', 'clipping', 'silence']);
    for (const c of r.checks) expect(c.threshold).toBeTruthy();
    expect(TECHNICAL_CHECKS_VERSION).toBe('technical-checks/1.0.0');
  });
  it('is deterministic', () => {
    expect(runTechnicalChecks(good, expect30)).toEqual(runTechnicalChecks({ ...good }, { ...expect30 }));
  });
  it.each([
    ['some outputs missing', { ...good }, { ...expect30, deliveredOutputs: 1 }, 'outputs_present', 'warn', true],
    ['no outputs delivered', { ...good }, { ...expect30, deliveredOutputs: 0 }, 'outputs_present', 'fail', true],
    ['checksum mismatch', { ...good }, expect30, 'file_integrity', 'fail', false],
    ['unaccepted codec', { ...good, codec: 'wmav2' }, expect30, 'valid_format', 'fail', true],
    ['short duration', { ...good, durationMs: 20_000 }, expect30, 'expected_duration', 'warn', true],
    ['low sample rate', { ...good, sampleRate: 22050 }, expect30, 'sample_rate', 'warn', true],
    ['mono', { ...good, channels: 1 }, expect30, 'channels', 'warn', true],
    ['quiet', { ...good, integratedLufs: -24 }, expect30, 'loudness_range', 'warn', true],
    ['far too quiet', { ...good, integratedLufs: -40 }, expect30, 'loudness_range', 'fail', true],
    ['unmeasurable loudness', { ...good, integratedLufs: null }, expect30, 'loudness_range', 'fail', true],
    ['hot true peak', { ...good, truePeakDbtp: -0.2 }, expect30, 'true_peak', 'warn', true],
    ['over full scale', { ...good, truePeakDbtp: 1.2 }, expect30, 'true_peak', 'fail', true],
    ['a little clipping', { ...good, clippedSamples: 3 }, expect30, 'clipping', 'warn', true],
    ['heavy clipping', { ...good, clippedSamples: 400 }, expect30, 'clipping', 'fail', true],
    ['long lead-in', { ...good, silenceLeadingMs: 3000, silenceTotalMs: 3000 }, expect30, 'silence', 'warn', true],
    ['mostly silent', { ...good, silenceTotalMs: 20_000 }, expect30, 'silence', 'fail', true],
  ] as const)('%s', (_n, m, e, check, outcome, checksum) => {
    const r = runTechnicalChecks(m as AudioMeasurements, e, DEFAULT_THRESHOLDS, checksum);
    expect(outcomeOf(r, check)).toBe(outcome);
    expect(r.overall).toBe(outcome);
  });
  it('overall is the worst individual verdict', () => {
    expect(runTechnicalChecks({ ...good, channels: 1, clippedSamples: 500 }, expect30).overall).toBe('fail');
  });
});
