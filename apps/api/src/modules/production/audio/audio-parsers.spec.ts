import { parseAstats, parseEbur128, parseSilence, waveformFrom } from './audio-analyzer';
import { buildMixFilter, loudnormFilter, MASTERING_PROFILES, outputArgs, parseLoudnorm, profileOrThrow } from './mastering-profiles';

// Captured from ffmpeg 8.1.1 (see the audit in the stage 2 commit).
const EBUR = `[Parsed_ebur128_0 @ 0x7fec4a018080] Summary:

  Integrated loudness:
    I:         -21.8 LUFS
    Threshold: -31.8 LUFS

  Loudness range:
    LRA:        20.0 LU
    Threshold: -41.8 LUFS

  True peak:
    Peak:      -18.1 dBFS
`;
const ASTATS = `[Parsed_astats_0 @ 0x1] Channel: 1
[Parsed_astats_0 @ 0x1] Peak level dB: -18.063656
[Parsed_astats_0 @ 0x1] Peak count: 1440
[Parsed_astats_0 @ 0x1] Overall
[Parsed_astats_0 @ 0x1] Min level: -4095.000000
[Parsed_astats_0 @ 0x1] Peak level dB: -0.01
[Parsed_astats_0 @ 0x1] Peak count: 77.000000
`;
const LOUDNORM = `...noise...\n{\n\t"input_i" : "-21.75",\n\t"input_tp" : "-18.06",\n\t"input_lra" : "0.00",\n\t"input_thresh" : "-31.75",\n\t"output_i" : "-13.95",\n\t"output_tp" : "-10.27",\n\t"output_lra" : "0.00",\n\t"output_thresh" : "-23.95",\n\t"normalization_type" : "dynamic",\n\t"target_offset" : "-0.05"\n}\n[out#0/null] video:0KiB`;

describe('ffmpeg log parsers', () => {
  it('reads integrated loudness, loudness range and true peak from the ebur128 summary', () => {
    expect(parseEbur128(EBUR)).toEqual({ integratedLufs: -21.8, loudnessRangeLu: 20, truePeakDbtp: -18.1 });
  });
  it('treats a silent file (-inf) as unmeasurable, not as a number', () => {
    expect(parseEbur128('Summary:\n  I:         -inf LUFS\n  LRA:        0.0 LU\n  Peak:      -inf dBFS')).toMatchObject({ integratedLufs: null });
  });
  it('treats the R128 absolute-gate floor (-70 LUFS, what digital silence reports) as unmeasurable', () => {
    expect(parseEbur128('Summary:\n  I:         -70.0 LUFS\n  LRA:        0.0 LU\n  True peak:\n    Peak:      -inf dBFS')).toEqual({ integratedLufs: null, loudnessRangeLu: 0, truePeakDbtp: null });
    expect(parseEbur128('Summary:\n  I:         -69.9 LUFS')).toMatchObject({ integratedLufs: -69.9 });
  });
  it('takes the whole-file (last) astats block, not the per-channel one', () => {
    expect(parseAstats(ASTATS)).toEqual({ samplePeakDbfs: -0.01, peakCount: 77 });
  });
  it('finds leading, trailing and total silence, including silence that runs to the end of the file', () => {
    const log = 'silence_start: 0\nsilence_end: 2.000023 | silence_duration: 2.000023\nsilence_start: 3\nsilence_end: 5 | silence_duration: 2';
    expect(parseSilence(log, 5000)).toEqual({ leadingMs: 2000, trailingMs: 2000, totalMs: 4000 });
    expect(parseSilence('silence_start: 4.5', 5000)).toEqual({ leadingMs: 0, trailingMs: 500, totalMs: 500 });   // still silent at EOF
    expect(parseSilence('', 5000)).toEqual({ leadingMs: 0, trailingMs: 0, totalMs: 0 });
  });
  it('summarises a waveform into normalised peak buckets', () => {
    const s = new Float32Array(1000).fill(0.1);
    s[500] = -0.9;
    const w = waveformFrom(s, 10);
    expect(w).toHaveLength(10);
    expect(Math.max(...w)).toBe(0.9);
    expect(waveformFrom(new Float32Array(0), 10)).toEqual([]);
  });
});

describe('mastering profiles and mix filters', () => {
  it('parses the loudnorm JSON block and refuses an unmeasurable (silent) file', () => {
    expect(parseLoudnorm(LOUDNORM)).toMatchObject({ input_i: -21.75, input_tp: -18.06, target_offset: -0.05 });
    expect(() => parseLoudnorm(LOUDNORM.replace('"-21.75"', '"-inf"'))).toThrow(/silence|unmeasurable/);
    expect(() => parseLoudnorm('no json here')).toThrow(/no measurement/);
  });
  it('builds the second-pass filter from the profile and the first-pass measurement', () => {
    const f = loudnormFilter(profileOrThrow('streaming_standard'), parseLoudnorm(LOUDNORM), 44100);
    expect(f).toContain('I=-14:TP=-1:LRA=11');
    expect(f).toContain('measured_I=-21.75');
    expect(f.endsWith('aresample=44100')).toBe(true);
  });
  it('knows only its own profiles and gives each a fixed output', () => {
    expect(() => profileOrThrow('../../etc/passwd')).toThrow(/Unknown mastering profile/);
    expect(Object.keys(MASTERING_PROFILES).sort()).toEqual(['broadcast_r128', 'convert_flac', 'convert_mp3_320', 'convert_wav16', 'streaming_quiet', 'streaming_standard']);
    expect(outputArgs(profileOrThrow('convert_mp3_320'))).toMatchObject({ extension: 'mp3', mime: 'audio/mpeg' });
    expect(outputArgs(profileOrThrow('streaming_standard')).args).toContain('pcm_s24le');
  });
  it('builds a mix filter only from a closed, range-checked set of parameters', () => {
    expect(buildMixFilter({ gainDb: -6, highpassHz: 30, fadeOutSeconds: 2 }, 10)).toBe('highpass=f=30,volume=-6dB,afade=t=out:st=8.000:d=2');
    expect(() => buildMixFilter({ gainDb: 50 }, 10)).toThrow(/gainDb must be a number between/);
    expect(() => buildMixFilter({ highpassHz: NaN }, 10)).toThrow(/highpassHz/);
    expect(() => buildMixFilter({ gainDb: '1;rm -rf /' as unknown as number }, 10)).toThrow(/gainDb/);
    expect(() => buildMixFilter({ evil: 1 } as never, 10)).toThrow(/Unknown mix parameter "evil"/);
    expect(() => buildMixFilter({ fadeOutSeconds: 12 }, 10)).toThrow(/shorter than the track/);
    expect(() => buildMixFilter({}, 10)).toThrow(/at least one change/);
  });
});
