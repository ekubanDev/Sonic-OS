import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Errors } from '../../../common/errors';
import type { AuthContext, ClientMeta } from '../../../common/request-context';
import { AppConfigService } from '../../../config/app-config.service';
import { DatabaseService, PgError, Tx } from '../../../database/database.service';
import { AuditService } from '../../audit/audit.service';
import { MediaService } from '../../storage/media.service';
import { AnalysisRow, AnalysisView, toAnalysisView } from './analysis-view';
import { ANALYZER, AudioAnalyzer, AudioMeasurements } from './audio-analyzer';
import { AudioToolError, FfmpegRunner } from './ffmpeg-runner';
import {
  buildMixFilter, loudnormFilter, loudnormMeasureFilter, MasteringProfile, MixParams, outputArgs, parseLoudnorm, profileOrThrow,
} from './mastering-profiles';

export const FFMPEG_RUNNER = Symbol('FFMPEG_RUNNER');

export interface ProcessingResult {
  id: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
  resultAssetVersionId: string | null;
  error: string | null;
}

/** Deterministic problems with THIS input (bad parameters, unmeasurable audio): recorded as failed, not retried. */
class ProcessingRefused extends Error {}

const LOUDNESS_TOLERANCE_LU = 1.0;
const TRUE_PEAK_TOLERANCE_DB = 0.2;

/**
 * Audio inspection and processing for production jobs.
 *
 * Guarantees (each tested):
 *  - ORIGINALS ARE NEVER OVERWRITTEN: every result is a NEW asset whose bytes go through MediaService.ingestBytes
 *    (quarantine, server-side size/SHA-256/type verification), and the source version is only ever read;
 *  - work is IDEMPOTENT: the same source + parameters returns the existing record, and an interrupted run resumes;
 *  - results are checked BEFORE they are stored (a master that misses its loudness target is a failed job, not an asset),
 *    and re-read from storage afterwards to prove the stored bytes hash to what was written;
 *  - transient problems (tool timeout, storage outage) are rethrown for the workflow to retry; only deterministic
 *    problems mark a job `failed`.
 */
@Injectable()
export class AudioProductionService {
  private readonly logger = new Logger(AudioProductionService.name);
  private toolVersion?: Promise<string>;
  private readonly analyzer: AudioAnalyzer;

  constructor(
    private readonly db: DatabaseService,
    private readonly audit: AuditService,
    private readonly media: MediaService,
    private readonly config: AppConfigService,
    @Inject(FFMPEG_RUNNER) private readonly ffmpeg: FfmpegRunner,
  ) {
    this.analyzer = new AudioAnalyzer(ffmpeg, config.get('AUDIO_MAX_INPUT_BYTES'));
  }

  private ctx(a: AuthContext) {
    return { userId: a.userId, tenantId: a.tenantId };
  }

  private version(): Promise<string> {
    this.toolVersion ??= this.ffmpeg.version().catch((e) => { this.toolVersion = undefined; throw e; });
    return this.toolVersion;
  }

  // ------------------------------------------------------------ plumbing ---
  private async versionInfo(tx: Tx, versionId: string) {
    const v = await tx.maybeOne<{ id: string; object_key: string; sha256: Buffer; status: string; name: string; size_bytes: string }>(
      `SELECT v.id, v.object_key, v.sha256, v.status, a.name, v.size_bytes FROM media_asset_versions v JOIN media_assets a ON a.id = v.asset_id WHERE v.id = $1`, [versionId]);
    if (!v) throw Errors.notFound('Media asset version');
    if (v.status !== 'verified') throw Errors.conflict('Only verified media can be processed');
    return v;
  }

  /** Copies a stored object into a private temp directory (size-capped, hash-checked) for the duration of `fn`. */
  private async withLocalCopy<T>(key: string, expectedSha256: Buffer, fn: (path: string, dir: string) => Promise<T>): Promise<{ result: T; checksumMatches: boolean }> {
    const max = this.config.get('AUDIO_MAX_INPUT_BYTES');
    const head = await this.media.store.head(key);
    if (!head) throw new AudioToolError('The stored file is missing', 'failed');
    if (head.size > max) throw new AudioToolError(`The file is ${head.size} bytes; the limit is ${max}`, 'too_large');
    const dir = await mkdtemp(join(tmpdir(), 'sonic-audio-'));      // mode 0700
    try {
      const path = join(dir, 'input.bin');
      const hash = createHash('sha256');
      let seen = 0;
      await new Promise<void>((resolve, reject) => {
        const out = createWriteStream(path, { mode: 0o600 });
        out.on('error', reject);
        out.on('finish', resolve);
        (async () => {
          for await (const chunk of await this.media.store.read(key)) {
            seen += chunk.length;
            if (seen > max) throw new AudioToolError('The stored file is larger than the limit', 'too_large');
            hash.update(chunk);
            if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
          }
          out.end();
        })().catch((e) => { out.destroy(); reject(e); });
      });
      const checksumMatches = hash.digest().equals(expectedSha256);
      return { result: await fn(path, dir), checksumMatches };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Re-reads a stored version and confirms its bytes hash to the recorded SHA-256 (output integrity). */
  async verifyStored(auth: AuthContext, versionId: string): Promise<boolean> {
    const v = await this.db.withContext(this.ctx(auth), (tx) => this.versionInfo(tx, versionId));
    const hash = createHash('sha256');
    for await (const chunk of await this.media.store.read(v.object_key)) hash.update(chunk);
    return hash.digest().equals(v.sha256);
  }

  // ------------------------------------------------------------ analysis ---
  async analyzeVersion(auth: AuthContext, jobId: string, versionId: string, purpose: 'source' | 'processed', outputId: string | null = null): Promise<AnalysisView> {
    const analyzerVersion = `${await this.version()}/a1`;
    const find = (tx: Tx) => tx.maybeOne<AnalysisRow>('SELECT * FROM audio_analysis WHERE media_asset_version_id = $1 AND analyzer = $2 AND analyzer_version = $3', [versionId, ANALYZER.name, analyzerVersion]);
    const existing = await this.db.withContext(this.ctx(auth), find);
    if (existing) return toAnalysisView(existing);

    const info = await this.db.withContext(this.ctx(auth), (tx) => this.versionInfo(tx, versionId));
    let measured: { m: AudioMeasurements; matches: boolean };
    try {
      const r = await this.withLocalCopy(info.object_key, info.sha256, (path) => this.analyzer.analyze(path));
      measured = { m: r.result, matches: r.checksumMatches };
    } catch (e) {
      if (e instanceof AudioToolError && (e.kind === 'invalid_media' || e.kind === 'too_large')) throw Errors.conflict(`This file cannot be analysed: ${e.message}`);
      throw e;     // timeouts, missing tool, storage outage: transient, the caller retries
    }
    const m = measured.m;
    return this.db.withContext(this.ctx(auth), async (tx) => {
      await tx.exec(
        `INSERT INTO audio_analysis (tenant_id, job_id, media_asset_version_id, output_id, purpose, analyzer, analyzer_version, container, codec, duration_ms, sample_rate, channels, bit_depth,
           integrated_lufs, loudness_range_lu, true_peak_dbtp, sample_peak_dbfs, clipped_samples, silence_leading_ms, silence_trailing_ms, silence_total_ms, waveform_peaks, checksum_matches)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) ON CONFLICT (media_asset_version_id, analyzer, analyzer_version) DO NOTHING`,
        [auth.tenantId, jobId, versionId, outputId, purpose, ANALYZER.name, analyzerVersion, m.container, m.codec, m.durationMs, m.sampleRate, m.channels, m.bitDepth,
          m.integratedLufs, m.loudnessRangeLu, m.truePeakDbtp, m.samplePeakDbfs, m.clippedSamples, m.silenceLeadingMs, m.silenceTrailingMs, m.silenceTotalMs, JSON.stringify(m.waveformPeaks), measured.matches]);
      return toAnalysisView((await find(tx))!);
    });
  }

  // -------------------------------------------------------------- mixing ---
  async mix(auth: AuthContext, jobId: string, outputId: string, params: MixParams, client: ClientMeta): Promise<ProcessingResult> {
    const tool = `ffmpeg`;
    const toolVersion = await this.version();
    const src = await this.db.withContext(this.ctx(auth), async (tx) => {
      const o = await tx.maybeOne<{ media_asset_version_id: string; job_id: string }>('SELECT media_asset_version_id, job_id FROM generation_outputs WHERE id = $1', [outputId]);
      if (!o || o.job_id !== jobId) throw Errors.notFound('Output');
      return { versionId: o.media_asset_version_id, info: await this.versionInfo(tx, o.media_asset_version_id) };
    });
    const sourceAnalysis = await this.analyzeVersion(auth, jobId, src.versionId, 'source', outputId);
    try {
      buildMixFilter(params, sourceAnalysis.durationMs / 1000);        // validate BEFORE creating any record
    } catch (e) {
      throw Errors.badRequest((e as Error).message);
    }

    const row = await this.db.withContext(this.ctx(auth), async (tx) => {
      const created = await tx.savepoint(() => tx.maybeOne<{ id: string }>(
        `INSERT INTO mixing_sessions (tenant_id, job_id, source_output_id, tool, tool_version, parameters, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (source_output_id, parameters_sha256) DO NOTHING RETURNING id`, [auth.tenantId, jobId, outputId, tool, toolVersion, JSON.stringify(params), auth.userId]));
      // Match on the stored parameters (jsonb equality), not on a recomputed digest: it cannot drift from the trigger's text form.
      const id = created?.id ?? (await tx.one<{ id: string }>(
        'SELECT id FROM mixing_sessions WHERE source_output_id = $1 AND tool = $2 AND tool_version = $3 AND parameters = $4::jsonb',
        [outputId, tool, toolVersion, JSON.stringify(params)])).id;
      return tx.one<{ id: string; status: ProcessingResult['status']; result_asset_version_id: string | null; error: string | null }>('SELECT id, status, result_asset_version_id, error FROM mixing_sessions WHERE id = $1', [id]);
    });
    if (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') return this.toResult(row);

    await this.db.withContext(this.ctx(auth), (tx) => tx.exec("UPDATE mixing_sessions SET status = 'running' WHERE id = $1 AND status = 'pending'", [row.id]));
    try {
      const filter = buildMixFilter(params, sourceAnalysis.durationMs / 1000);
      const processed = await this.processToAsset(auth, src.info, filter, { args: ['-c:a', 'pcm_s24le', '-f', 'wav'], extension: 'wav', mime: 'audio/wav' }, `${src.info.name} (mix)`, `mix:${row.id}`, client);
      await this.analyzeVersion(auth, jobId, processed.versionId, 'processed');
      return this.db.withContext(this.ctx(auth), async (tx) => {
        await tx.exec("UPDATE mixing_sessions SET status = 'completed', result_asset_version_id = $2, finished_at = now() WHERE id = $1 AND status IN ('pending','running')", [row.id, processed.versionId]);
        await this.audit.record(tx, { action: 'production.mix_completed', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'mixing_session', targetId: row.id, metadata: { jobId, outputId }, client });
        return this.toResult(await tx.one('SELECT id, status, result_asset_version_id, error FROM mixing_sessions WHERE id = $1', [row.id]));
      });
    } catch (e) {
      return this.failOrRethrow(auth, 'mixing_sessions', row.id, e);
    }
  }

  // ----------------------------------------------------------- mastering ---
  /** Masters (loudness) or converts (format) a verified version into a NEW asset. */
  async master(auth: AuthContext, jobId: string, sourceVersionId: string, profileKey: string, mixingSessionId: string | null, client: ClientMeta): Promise<ProcessingResult> {
    let profile: MasteringProfile;
    try {
      profile = profileOrThrow(profileKey);
    } catch (e) {
      throw Errors.badRequest((e as Error).message);
    }
    const toolVersion = await this.version();
    const info = await this.db.withContext(this.ctx(auth), (tx) => this.versionInfo(tx, sourceVersionId));
    const sourceAnalysis = await this.analyzeVersion(auth, jobId, sourceVersionId, 'source');

    const row = await this.db.withContext(this.ctx(auth), async (tx) => {
      const created = await tx.savepoint(() => tx.maybeOne<{ id: string }>(
        `INSERT INTO mastering_jobs (tenant_id, job_id, mixing_session_id, source_asset_version_id, profile_key, profile_params, tool, tool_version, created_by) VALUES ($1,$2,$3,$4,$5,$6,'ffmpeg',$7,$8)
         ON CONFLICT (source_asset_version_id, profile_key, params_sha256) DO NOTHING RETURNING id`, [auth.tenantId, jobId, mixingSessionId, sourceVersionId, profile.key, JSON.stringify(profile), toolVersion, auth.userId]));
      const id = created?.id ?? (await tx.one<{ id: string }>(
        `SELECT id FROM mastering_jobs WHERE source_asset_version_id = $1 AND profile_key = $2 AND tool = 'ffmpeg' AND tool_version = $3 AND profile_params = $4::jsonb`,
        [sourceVersionId, profile.key, toolVersion, JSON.stringify(profile)])).id;
      return tx.one<{ id: string; status: ProcessingResult['status']; result_asset_version_id: string | null; error: string | null }>('SELECT id, status, result_asset_version_id, error FROM mastering_jobs WHERE id = $1', [id]);
    });
    if (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') return this.toResult(row);

    await this.db.withContext(this.ctx(auth), (tx) => tx.exec("UPDATE mastering_jobs SET status = 'running' WHERE id = $1 AND status = 'pending'", [row.id]));
    try {
      const out = outputArgs(profile);
      const processed = await this.processToAsset(auth, info, null, out, `${info.name} (${profile.key})`, `master:${row.id}`, client, async (inputPath, dir) => {
        if (profile.kind === 'convert') return { filter: null, check: null };
        let measure;
        try {
          measure = parseLoudnorm(await this.ffmpeg.filterLog(inputPath, loudnormMeasureFilter(profile)));
        } catch (e) {
          if (e instanceof AudioToolError) throw e;
          throw new ProcessingRefused((e as Error).message);
        }
        void dir;
        return {
          filter: loudnormFilter(profile, measure, sourceAnalysis.sampleRate),
          check: (m: AudioMeasurements) => {
            if (m.integratedLufs === null || Math.abs(m.integratedLufs - profile.targetLufs!) > LOUDNESS_TOLERANCE_LU) {
              throw new ProcessingRefused(`The master measured ${m.integratedLufs} LUFS, outside +/-${LOUDNESS_TOLERANCE_LU} of the ${profile.targetLufs} LUFS target`);
            }
            if (m.truePeakDbtp === null || m.truePeakDbtp > profile.truePeakDbtp! + TRUE_PEAK_TOLERANCE_DB) {
              throw new ProcessingRefused(`The master's true peak ${m.truePeakDbtp} dBTP exceeds the ${profile.truePeakDbtp} dBTP ceiling`);
            }
          },
        };
      });
      const integrity = await this.verifyStored(auth, processed.versionId);
      if (!integrity) throw new ProcessingRefused('The stored result does not hash to what was written');
      await this.analyzeVersion(auth, jobId, processed.versionId, 'processed');
      return this.db.withContext(this.ctx(auth), async (tx) => {
        await tx.exec("UPDATE mastering_jobs SET status = 'completed', result_asset_version_id = $2, integrity_verified = true, finished_at = now() WHERE id = $1 AND status IN ('pending','running')", [row.id, processed.versionId]);
        await this.audit.record(tx, { action: 'production.master_completed', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'mastering_job', targetId: row.id, metadata: { jobId, profile: profile.key }, client });
        return this.toResult(await tx.one('SELECT id, status, result_asset_version_id, error FROM mastering_jobs WHERE id = $1', [row.id]));
      });
    } catch (e) {
      return this.failOrRethrow(auth, 'mastering_jobs', row.id, e);
    }
  }

  // ------------------------------------------------------------- internals ---
  /**
   * Transcodes `src` to a temp file, optionally checks the result, then stores it as a NEW verified asset.
   * `prepare` may compute a filter (two-pass loudnorm) and a post-condition check on the measured result.
   */
  private async processToAsset(
    auth: AuthContext, src: { object_key: string; sha256: Buffer }, filter: string | null, out: { args: string[]; extension: string; mime: string },
    name: string, idempotencyKey: string, client: ClientMeta,
    prepare?: (inputPath: string, dir: string) => Promise<{ filter: string | null; check: ((m: AudioMeasurements) => void) | null }>,
  ): Promise<{ versionId: string }> {
    const { result } = await this.withLocalCopy(src.object_key, src.sha256, async (inputPath, dir) => {
      const plan = prepare ? await prepare(inputPath, dir) : { filter, check: null };
      const outPath = join(dir, `output.${out.extension}`);
      await this.ffmpeg.transform(inputPath, outPath, plan.filter, out.args);
      if (plan.check) plan.check(await this.analyzer.analyze(outPath));
      return readFile(outPath);
    });
    const asset = await this.media.ingestBytes(auth, { name, assetKind: 'audio', filename: `${name.replace(/[^\w.-]+/g, '_').slice(0, 120)}.${out.extension}`, mimeType: out.mime, bytes: result, idempotencyKey }, client);
    const v = asset.versions[asset.versions.length - 1];
    if (v.status !== 'verified') throw new AudioToolError('The processed file was not verified by storage', 'failed');
    return { versionId: v.id };
  }

  private async failOrRethrow(auth: AuthContext, table: 'mixing_sessions' | 'mastering_jobs', id: string, e: unknown): Promise<ProcessingResult> {
    const deterministic = e instanceof ProcessingRefused || (e instanceof AudioToolError && (e.kind === 'invalid_media' || e.kind === 'too_large'));
    if (!deterministic) throw e;       // transient: leave the record `running` so a retry resumes it
    const message = (e as Error).message.slice(0, 500);
    this.logger.warn(`${table} ${id} failed deterministically: ${message}`);
    return this.db.withContext(this.ctx(auth), async (tx) => {
      await tx.exec(`UPDATE ${table} SET status = 'failed', error = $2, finished_at = now() WHERE id = $1 AND status IN ('pending','running')`, [id, message]);
      return this.toResult(await tx.one(`SELECT id, status, result_asset_version_id, error FROM ${table} WHERE id = $1`, [id]));
    });
  }

  private toResult(r: { id: string; status: ProcessingResult['status']; result_asset_version_id: string | null; error: string | null }): ProcessingResult {
    return { id: r.id, status: r.status, resultAssetVersionId: r.result_asset_version_id, error: r.error };
  }
}

export { PgError };
