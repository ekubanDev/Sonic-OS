/**
 * Module 04 / Stage 2: audio inspection and processing against REAL ffmpeg, PostgreSQL and MinIO.
 * Provider audio comes from the labelled simulated provider; nothing here claims real music generation.
 */
import { createHash, randomBytes } from 'node:crypto';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Pool } from 'pg';
import { ClientMeta } from '../src/common/request-context';
import { AppConfigService } from '../src/config/app-config.service';
import { DatabaseService } from '../src/database/database.service';
import { AuditService } from '../src/modules/audit/audit.service';
import { AudioAnalyzer } from '../src/modules/production/audio/audio-analyzer';
import { AudioProductionService, FFMPEG_RUNNER } from '../src/modules/production/audio/audio-production.service';
import { AudioToolError, FfmpegRunner } from '../src/modules/production/audio/ffmpeg-runner';
import { runTechnicalChecks } from '../src/modules/production/audio/quality-checks';
import { FakeMusicProvider } from '../src/modules/production/providers/fake-music-provider';
import { synthWav } from '../src/modules/production/providers/wav-synth';
import { MediaService } from '../src/modules/storage/media.service';
import { authFor } from './support/auth';
import { createTestApp, signUp, TestApp } from './support/app';
import { ownerPool } from './support/db';

jest.setTimeout(180_000);
const client: ClientMeta = { ip: '127.0.0.1', userAgent: 'jest' };
type Ctx = Awaited<ReturnType<typeof authFor>>;

describe('production audio services (real ffmpeg, Postgres, MinIO)', () => {
  let t: TestApp;
  let owner: Pool;
  let audio: AudioProductionService;
  let media: MediaService;
  let runner: FfmpegRunner;
  let ctx: Ctx;
  let rival: Ctx;
  const q = <T = Record<string, unknown>>(sql: string, p: unknown[] = []) => owner.query(sql, p).then((r) => r.rows as T[]);

  /** A job with one generated output whose audio is `bytes` (stored through the normal verified path). Fixture rows bypass the guards on purpose: guards are tested in production-schema. */
  async function fixture(bytes: Buffer, c: Ctx = ctx) {
    const asset = await media.ingestBytes(c, { name: 'provider output', assetKind: 'audio', filename: 'out.wav', mimeType: 'audio/wav', bytes, idempotencyKey: `fx-${randomBytes(6).toString('hex')}` }, client);
    const versionId = asset.versions[0].id;
    const cn = await owner.connect();
    try {
      await cn.query('BEGIN');
      await cn.query("SET LOCAL session_replication_role = 'replica'");
      const id = async (sql: string, p: unknown[]) => (await cn.query(sql, p)).rows[0].id as string;
      const job = await id("INSERT INTO production_jobs (tenant_id, title, objective, created_by) VALUES ($1, 'Audio test', 'x', $2) RETURNING id", [c.tenantId, c.userId]);
      const brief = await id("INSERT INTO production_briefs (tenant_id, job_id, version, source, content) VALUES ($1, $2, 1, 'human', '{}') RETURNING id", [c.tenantId, job]);
      const plan = await id("INSERT INTO production_plans (tenant_id, job_id, version, brief_id, steps, provider_key, model_key, simulated, estimated_cost_micros, max_exposure_micros, exposure_class, provider_limits, author_kind) VALUES ($1,$2,1,$3,'[]','simulated','sim-1',true,1,1,'bounded','{\"a\":1}','human') RETURNING id", [c.tenantId, job, brief]);
      const spec = await id("INSERT INTO composition_specs (tenant_id, job_id, version, spec, author_kind) VALUES ($1,$2,1,'{}','human') RETURNING id", [c.tenantId, job]);
      const req = await id("INSERT INTO generation_requests (tenant_id, job_id, plan_id, composition_spec_id, provider_key, model_key, simulated, kind, prompt_text, estimated_cost_micros, idempotency_key) VALUES ($1,$2,$3,$4,'simulated','sim-1',true,'full_song','p',1,$5) RETURNING id", [c.tenantId, job, plan, spec, `k-${randomBytes(6).toString('hex')}`]);
      const att = await id("INSERT INTO generation_attempts (tenant_id, request_id, attempt_number, provider_key) VALUES ($1,$2,1,'simulated') RETURNING id", [c.tenantId, req]);
      const output = await id("INSERT INTO generation_outputs (tenant_id, job_id, request_id, attempt_id, output_index, kind, media_asset_version_id, simulated) VALUES ($1,$2,$3,$4,0,'full_mix',$5,true) RETURNING id", [c.tenantId, job, req, att, versionId]);
      await cn.query('COMMIT');
      return { jobId: job, outputId: output, versionId, asset, bytes };
    } catch (e) { await cn.query('ROLLBACK'); throw e; } finally { cn.release(); }
  }
  const assetCount = async (c: Ctx = ctx) => (await q<{ n: number }>('SELECT count(*)::int AS n FROM media_assets WHERE tenant_id = $1', [c.tenantId]))[0].n;
  const normal = (extra: Partial<Parameters<typeof synthWav>[0]> = {}) => synthWav({ seedText: `t-${randomBytes(4).toString('hex')}`, seconds: 6, ...extra });

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerPool();
    audio = t.app.get(AudioProductionService);
    media = t.app.get(MediaService);
    runner = t.app.get<FfmpegRunner>(FFMPEG_RUNNER);
    ctx = await authFor(t, await signUp(t, 'audioowner', 'Audio Label'));
    rival = await authFor(t, await signUp(t, 'audiorival', 'Rival Audio'));
  }, 90_000);
  afterAll(async () => {
    await t.close();
    await owner.end();
  });

  describe('server-side ingest (provider bytes get no shortcut)', () => {
    it('stores bytes as a verified asset through the same quarantine path as uploads, and is idempotent per key', async () => {
      const bytes = normal();
      const key = `ing-${randomBytes(5).toString('hex')}`;
      const a = await media.ingestBytes(ctx, { name: 'gen', assetKind: 'audio', filename: 'g.wav', mimeType: 'audio/wav', bytes, idempotencyKey: key }, client);
      expect(a.versions[0]).toMatchObject({ status: 'verified', mimeType: 'audio/wav', sha256: createHash('sha256').update(bytes).digest('hex') });
      const before = await assetCount();
      const again = await media.ingestBytes(ctx, { name: 'gen', assetKind: 'audio', filename: 'g.wav', mimeType: 'audio/wav', bytes, idempotencyKey: key }, client);
      expect(again.id).toBe(a.id);
      expect(await assetCount()).toBe(before);
    });
    it('rejects mislabelled content: text declared as WAV never becomes a verified asset', async () => {
      await expect(media.ingestBytes(ctx, { name: 'bad', assetKind: 'audio', filename: 'bad.wav', mimeType: 'audio/wav', bytes: Buffer.from('this is not audio at all'), idempotencyKey: `bad-${randomBytes(5).toString('hex')}` }, client)).rejects.toThrow(/rejected|not audio|does not match/i);
    });
    it('an oversized or disallowed declaration is refused before anything is written', async () => {
      await expect(media.ingestBytes(ctx, { name: 'x', assetKind: 'lyrics', filename: 'x.wav', mimeType: 'audio/wav', bytes: normal(), idempotencyKey: `dis-${randomBytes(5).toString('hex')}` }, client)).rejects.toThrow(/not allowed/);
    });
  });

  describe('analysis', () => {
    it('measures format, duration, sample rate, channels, loudness, peaks, silence and a waveform, and verifies the checksum', async () => {
      const f = await fixture(normal({ seconds: 6 }));
      const a = await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source', f.outputId);
      expect(a).toMatchObject({ container: expect.stringContaining('wav'), codec: 'pcm_s16le', sampleRate: 44100, channels: 2, bitDepth: 16, checksumMatches: true, purpose: 'source' });
      expect(Math.abs(a.durationMs - 6000)).toBeLessThan(30);
      expect(a.integratedLufs).toBeLessThan(0);
      expect(a.truePeakDbtp).not.toBeNull();
      expect(a.waveformPeaks).toHaveLength(200);
      expect(a.clippedSamples).toBe(0);
    });
    it('is idempotent: the second analysis returns the same record and stores no second row', async () => {
      const f = await fixture(normal());
      const a = await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source');
      const b = await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source');
      expect(b.id).toBe(a.id);
      expect((await q('SELECT 1 FROM audio_analysis WHERE media_asset_version_id = $1', [f.versionId])).length).toBe(1);
    });
    it('detects clipping', async () => {
      const f = await fixture(normal({ amplitude: 4 }));
      const a = await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source');
      expect(a.samplePeakDbfs).toBeGreaterThanOrEqual(-0.1);
      expect(a.clippedSamples).toBeGreaterThan(50);
      expect(runTechnicalChecks({ ...a, sha256: '', waveformPeaks: [], bitDepth: a.bitDepth, container: a.container!, codec: a.codec!, silenceLeadingMs: a.silenceLeadingMs, silenceTrailingMs: a.silenceTrailingMs, silenceTotalMs: a.silenceTotalMs } as never, { requestedDurationMs: 6000, expectedOutputs: 1, deliveredOutputs: 1 }).checks.find((c) => c.check === 'clipping')!.outcome).toBe('fail');
    });
    it('detects leading and trailing silence', async () => {
      const f = await fixture(normal({ seconds: 8, leadingSilence: 2, trailingSilence: 1.5 }));
      const a = await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source');
      expect(Math.abs(a.silenceLeadingMs - 2000)).toBeLessThan(150);
      expect(Math.abs(a.silenceTrailingMs - 1500)).toBeLessThan(150);
      expect(a.silenceTotalMs).toBeGreaterThan(3300);
    });
    it('reports a silent file honestly: loudness is "not measurable", never a made-up number', async () => {
      const f = await fixture(normal({ amplitude: 0 }));
      const a = await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source');
      expect(a.integratedLufs).toBeNull();
      expect(a.silenceTotalMs).toBeGreaterThan(5000);
    });
    it('another workspace cannot analyse this file', async () => {
      const f = await fixture(normal());
      await expect(audio.analyzeVersion(rival, f.jobId, f.versionId, 'source')).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('untrusted input is contained', () => {
    let dir: string;
    const analyzer = () => new AudioAnalyzer(runner, 50 * 1024 * 1024);
    beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), 'sonic-audio-test-')); });
    afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

    it('refuses a playlist/concat script disguised as audio (it points at a network URL)', async () => {
      const p = join(dir, 'evil.wav');
      await writeFile(p, 'ffconcat version 1.0\nfile http://example.invalid/steal.wav\n');
      await expect(analyzer().analyze(p)).rejects.toMatchObject({ kind: 'invalid_media' });
    });
    it('refuses a local-file-reading playlist as well', async () => {
      const p = join(dir, 'local.wav');
      await writeFile(p, 'ffconcat version 1.0\nfile /etc/hosts\n');
      await expect(analyzer().analyze(p)).rejects.toMatchObject({ kind: 'invalid_media' });
    });
    it('rejects garbage and truncated files with a classified, non-transient error', async () => {
      const junk = join(dir, 'junk.wav');
      await writeFile(junk, randomBytes(2048));
      await expect(analyzer().analyze(junk)).rejects.toMatchObject({ kind: 'invalid_media' });
      const ok = normal();
      const cut = join(dir, 'cut.wav');
      await writeFile(cut, ok.subarray(0, 30));
      await expect(analyzer().analyze(cut)).rejects.toBeInstanceOf(AudioToolError);
    });
    it('kills a run that exceeds its time limit', async () => {
      const slow = new FfmpegRunner({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', timeoutMs: 1 });
      const p = join(dir, 'big.wav');
      await writeFile(p, normal({ seconds: 20 }));
      await expect(new AudioAnalyzer(slow, 50 * 1024 * 1024).analyze(p)).rejects.toMatchObject({ kind: 'timeout' });
    });
    it('reports a missing tool plainly, and refuses oversized files before spawning anything', async () => {
      const missing = new FfmpegRunner({ ffmpegPath: '/nonexistent/ffmpeg', ffprobePath: '/nonexistent/ffprobe', timeoutMs: 5000 });
      const p = join(dir, 'x.wav');
      await writeFile(p, normal());
      await expect(new AudioAnalyzer(missing, 50 * 1024 * 1024).analyze(p)).rejects.toMatchObject({ kind: 'tool_missing' });
      await expect(new AudioAnalyzer(runner, 100).analyze(p)).rejects.toMatchObject({ kind: 'too_large' });
    });
  });

  describe('mixing: a new version, never an overwrite', () => {
    it('applies the mix to a NEW asset and leaves the original provider output byte-identical', async () => {
      const f = await fixture(normal({ seconds: 8 }));
      const original = await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source', f.outputId);
      const before = await assetCount();
      const r = await audio.mix(ctx, f.jobId, f.outputId, { gainDb: -6, fadeOutSeconds: 1 }, client);
      expect(r).toMatchObject({ status: 'completed', error: null });
      expect(r.resultAssetVersionId).not.toBe(f.versionId);
      expect(await assetCount()).toBe(before + 1);
      expect(await audio.verifyStored(ctx, f.versionId)).toBe(true);                       // the original still hashes to what the provider delivered
      const stored = await q<{ sha256: Buffer }>('SELECT sha256 FROM media_asset_versions WHERE id = $1', [f.versionId]);
      expect(stored[0].sha256.toString('hex')).toBe(createHash('sha256').update(f.bytes).digest('hex'));
      const processed = await audio.analyzeVersion(ctx, f.jobId, r.resultAssetVersionId!, 'processed');
      expect(processed.integratedLufs! - original.integratedLufs!).toBeGreaterThan(-6.6);
      expect(processed.integratedLufs! - original.integratedLufs!).toBeLessThan(-5.0);
    });
    it('is idempotent: the same mix returns the same session and result, with no second asset', async () => {
      const f = await fixture(normal());
      const a = await audio.mix(ctx, f.jobId, f.outputId, { gainDb: -3 }, client);
      const before = await assetCount();
      const b = await audio.mix(ctx, f.jobId, f.outputId, { gainDb: -3 }, client);
      expect(b).toEqual(a);
      expect(await assetCount()).toBe(before);
      expect((await q('SELECT 1 FROM mixing_sessions WHERE source_output_id = $1', [f.outputId])).length).toBe(1);
    });
    it('refuses invalid parameters before creating any record, and unknown or foreign outputs', async () => {
      const f = await fixture(normal());
      await expect(audio.mix(ctx, f.jobId, f.outputId, { gainDb: 99 }, client)).rejects.toMatchObject({ status: 400 });
      await expect(audio.mix(ctx, f.jobId, f.outputId, { shellInjection: '; rm -rf /' } as never, client)).rejects.toMatchObject({ status: 400 });
      expect((await q('SELECT 1 FROM mixing_sessions WHERE source_output_id = $1', [f.outputId])).length).toBe(0);
      await expect(audio.mix(rival, f.jobId, f.outputId, { gainDb: -1 }, client)).rejects.toMatchObject({ status: 404 });
    });
    it('a transient failure leaves the session `running` (not failed) and a retry resumes the SAME session', async () => {
      const f = await fixture(normal({ seconds: 8 }));
      // Warm the analysis with the real service so the flaky one reads the cached row: only the transcode step may fail (robust on a loaded machine).
      await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source', f.outputId);
      // Fails only at the transcode step, like a tool timeout mid-run: version lookup and analysis work, the session is created.
      class TimingOutRunner extends FfmpegRunner {
        override async transform(): Promise<string> { throw new AudioToolError('ffmpeg exceeded the limit', 'timeout'); }
      }
      const flaky = new AudioProductionService(t.app.get(DatabaseService), t.app.get(AuditService), media, t.app.get(AppConfigService),
        new TimingOutRunner({ ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', timeoutMs: 60_000 }));
      await expect(flaky.mix(ctx, f.jobId, f.outputId, { gainDb: -2 }, client)).rejects.toBeInstanceOf(AudioToolError);
      const rows = await q<{ id: string; status: string }>('SELECT id, status FROM mixing_sessions WHERE source_output_id = $1', [f.outputId]);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('running');
      const done = await audio.mix(ctx, f.jobId, f.outputId, { gainDb: -2 }, client);
      expect(done).toMatchObject({ id: rows[0].id, status: 'completed' });
    });
  });

  describe('mastering and conversion', () => {
    it('masters to the streaming target (-14 LUFS, true peak <= -1 dBTP), verifies integrity, and keeps the original', async () => {
      const f = await fixture(normal({ seconds: 10, amplitude: 0.1 }));
      const r = await audio.master(ctx, f.jobId, f.versionId, 'streaming_standard', null, client);
      expect(r).toMatchObject({ status: 'completed', error: null });
      const m = await audio.analyzeVersion(ctx, f.jobId, r.resultAssetVersionId!, 'processed');
      expect(Math.abs(m.integratedLufs! - -14)).toBeLessThanOrEqual(1.0);
      expect(m.truePeakDbtp!).toBeLessThanOrEqual(-0.8);
      expect(m).toMatchObject({ codec: 'pcm_s24le', sampleRate: 44100, channels: 2 });
      const [job] = await q<{ integrity_verified: boolean; result_asset_version_id: string; source_asset_version_id: string }>('SELECT integrity_verified, result_asset_version_id, source_asset_version_id FROM mastering_jobs WHERE id = $1', [r.id]);
      expect(job).toMatchObject({ integrity_verified: true, source_asset_version_id: f.versionId });
      expect(job.result_asset_version_id).not.toBe(f.versionId);
      expect(await audio.verifyStored(ctx, f.versionId)).toBe(true);
    });
    it('converts formats without changing level: MP3 320 and FLAC outputs are real files of that type', async () => {
      const f = await fixture(normal());
      const src = await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source');
      for (const [profile, codec, mime] of [['convert_mp3_320', 'mp3', 'audio/mpeg'], ['convert_flac', 'flac', 'audio/flac']] as const) {
        const r = await audio.master(ctx, f.jobId, f.versionId, profile, null, client);
        expect(r.status).toBe('completed');
        const a = await audio.analyzeVersion(ctx, f.jobId, r.resultAssetVersionId!, 'processed');
        expect(a.codec).toBe(codec);
        expect(Math.abs(a.integratedLufs! - src.integratedLufs!)).toBeLessThan(1.5);
        expect((await q<{ detected_mime: string }>('SELECT detected_mime FROM media_asset_versions WHERE id = $1', [r.resultAssetVersionId]))[0].detected_mime).toBe(mime);
      }
    });
    it('a silent source cannot be mastered: the job is recorded as FAILED with a reason, no asset is created, and the failure is stable on retry', async () => {
      const f = await fixture(normal({ amplitude: 0 }));
      const before = await assetCount();
      const r = await audio.master(ctx, f.jobId, f.versionId, 'streaming_standard', null, client);
      expect(r.status).toBe('failed');
      expect(r.error).toMatch(/silence|unmeasurable/);
      expect(r.resultAssetVersionId).toBeNull();
      expect(await assetCount()).toBe(before);
      expect(await audio.master(ctx, f.jobId, f.versionId, 'streaming_standard', null, client)).toEqual(r);
    });
    it('rejects an unknown profile and a foreign workspace', async () => {
      const f = await fixture(normal());
      await expect(audio.master(ctx, f.jobId, f.versionId, 'no_such_profile', null, client)).rejects.toMatchObject({ status: 400 });
      await expect(audio.master(rival, f.jobId, f.versionId, 'streaming_standard', null, client)).rejects.toMatchObject({ status: 404 });
    });
    it('detects stored bytes that no longer match their recorded hash (output integrity)', async () => {
      const f = await fixture(normal());
      const [{ object_key }] = await q<{ object_key: string }>('SELECT object_key FROM media_asset_versions WHERE id = $1', [f.versionId]);
      const tampered = normal();
      await media.store.put(object_key, tampered, { contentType: 'audio/wav', sha256Hex: createHash('sha256').update(tampered).digest('hex') });
      expect(await audio.verifyStored(ctx, f.versionId)).toBe(false);
      const a = await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source');
      expect(a.checksumMatches).toBe(false);                                                  // analysis flags it too
    });
  });

  describe('provider output through the whole Stage 2 path', () => {
    it('simulated provider -> verified asset -> analysis -> technical checks -> labelled as simulated', async () => {
      const provider = new FakeMusicProvider({ completion: 'synchronous', stems: 'provider_delivered' });
      const r = await provider.submit({ requestKey: 'pipeline-0001', modelKey: 'sim-1', kind: 'full_song', prompt: 'warm highlife guitars, uplifting', durationSeconds: 8, variants: 2, instrumental: false, outputFormat: 'wav', voice: { mode: 'generic_voice' }, maxCostMicros: null });
      if (r.state.status !== 'succeeded') throw new Error('expected success');
      const mixes = r.state.artifacts.filter((a) => !a.stem);
      expect(mixes).toHaveLength(2);
      expect(r.state.artifacts.filter((a) => a.stem).length).toBeGreaterThan(0);           // the simulated provider DELIVERED stems, so they may be recorded as such
      for (const art of mixes) {
        const bytes = await art.read();
        const asset = await media.ingestBytes(ctx, { name: art.filename, assetKind: 'audio', filename: art.filename, mimeType: art.mimeType, bytes, idempotencyKey: `gen:pipeline-0001:${art.index}` }, client);
        const f = await fixture(bytes);          // job fixture so the analysis row has a job
        const a = await audio.analyzeVersion(ctx, f.jobId, f.versionId, 'source');
        const report = runTechnicalChecks({ ...a, sha256: art.reportedSha256!, waveformPeaks: [], container: a.container!, codec: a.codec! } as never, { requestedDurationMs: 8000, expectedOutputs: 2, deliveredOutputs: mixes.length }, undefined, a.checksumMatches);
        expect(report.overall).not.toBe('fail');
        expect(a.checksumMatches).toBe(true);
        expect(createHash('sha256').update(bytes).digest('hex')).toBe(art.reportedSha256);       // the provider's claim matches what we recomputed
        expect(asset.versions[0].status).toBe('verified');
      }
    });
  });
});
