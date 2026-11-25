import { execFile } from 'node:child_process';

export class AudioToolError extends Error {
  constructor(message: string, readonly kind: 'invalid_media' | 'timeout' | 'tool_missing' | 'too_large' | 'failed', readonly stderrTail = '') {
    super(message);
    this.name = 'AudioToolError';
  }
}

export interface FfmpegConfig {
  ffmpegPath: string;
  ffprobePath: string;
  timeoutMs: number;
}

/** Containers the pipeline accepts. Everything else (playlists, concat scripts, images, video…) is refused at the demuxer. */
export const ALLOWED_INPUT_FORMATS = 'wav,mp3,flac,ogg,mov,mp4,m4a,aac,matroska,webm';

/**
 * Runs ffmpeg/ffprobe on files SONIC wrote to a private temp directory.
 *
 * Provider output is UNTRUSTED input to these tools. Mitigations, each verified against real ffmpeg 8.1:
 *  - `execFile` with an argument array: no shell, so no injection through file names or parameters;
 *  - `-protocol_whitelist file` and `-format_whitelist <audio containers>`: a crafted "audio" file that is really
 *    a playlist/concat script pointing at a network URL or a local path is refused ("Format not on whitelist");
 *  - a wall-clock timeout that kills the process, and a bounded output buffer;
 *  - `-nostdin`, and the caller refuses oversized inputs before spawning anything.
 */
export class FfmpegRunner {
  constructor(private readonly cfg: FfmpegConfig) {}

  private exec(file: string, args: string[], maxBuffer: number, encoding: 'utf8' | 'buffer' = 'utf8'): Promise<{ stdout: string | Buffer; stderr: string }> {
    return new Promise((resolve, reject) => {
      execFile(file, args, { timeout: this.cfg.timeoutMs, killSignal: 'SIGKILL', maxBuffer, encoding: encoding as BufferEncoding & 'buffer', windowsHide: true }, (err, stdout, stderr) => {
        const tail = String(stderr ?? '').slice(-1500);
        if (!err) return resolve({ stdout: stdout as string | Buffer, stderr: String(stderr ?? '') });
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string };
        if (e.code === 'ENOENT') return reject(new AudioToolError(`${file} is not installed or not on PATH`, 'tool_missing'));
        if (e.killed || e.signal === 'SIGKILL') return reject(new AudioToolError(`${file} exceeded the ${this.cfg.timeoutMs / 1000}s limit`, 'timeout', tail));
        if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new AudioToolError('tool output exceeded its limit', 'too_large', tail));
        const invalid = /Invalid data found|Format not on whitelist|Invalid argument|does not contain any stream|Error opening input|moov atom not found|could not find codec/i.test(tail);
        return reject(new AudioToolError(invalid ? 'The file is not valid audio in a supported format' : `${file} failed`, invalid ? 'invalid_media' : 'failed', tail));
      });
    });
  }

  private inputArgs(path: string): string[] {
    return ['-hide_banner', '-nostdin', '-protocol_whitelist', 'file', '-format_whitelist', ALLOWED_INPUT_FORMATS, '-i', path];
  }

  async version(): Promise<string> {
    const { stdout } = await this.exec(this.cfg.ffmpegPath, ['-version'], 1 << 20);
    return String(stdout).split('\n')[0].replace(/^ffmpeg version\s+/, '').split(' ')[0];
  }

  async probe(path: string): Promise<Record<string, unknown>> {
    const { stdout } = await this.exec(this.cfg.ffprobePath, [
      '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', ALLOWED_INPUT_FORMATS, '-print_format', 'json', '-show_format', '-show_streams', path,
    ], 4 << 20);
    return JSON.parse(String(stdout)) as Record<string, unknown>;
  }

  /** Runs a filter graph to the null muxer and returns the log (ffmpeg prints measurements to stderr). */
  async filterLog(path: string, filter: string): Promise<string> {
    const { stderr } = await this.exec(this.cfg.ffmpegPath, [...this.inputArgs(path), '-vn', '-af', filter, '-f', 'null', '-'], 32 << 20);
    return stderr;
  }

  /** Decodes to raw 32-bit float mono PCM at a low rate (for waveform peaks). Output size is bounded by the caller's maxBytes. */
  async decodeMono(path: string, sampleRate: number, maxBytes: number): Promise<Float32Array> {
    const { stdout } = await this.exec(this.cfg.ffmpegPath, [...this.inputArgs(path), '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', '-loglevel', 'error', '-'], maxBytes, 'buffer');
    const buf = stdout as Buffer;
    return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength - (buf.byteLength % 4)));
  }

  /** Transcodes/filters `input` to `output`. `outputArgs` come from validated builders only, never from user text. */
  async transform(input: string, output: string, audioFilter: string | null, outputArgs: string[]): Promise<string> {
    const args = [...this.inputArgs(input), '-vn', ...(audioFilter ? ['-af', audioFilter] : []), '-map_metadata', '-1', ...outputArgs, '-y', output];
    const { stderr } = await this.exec(this.cfg.ffmpegPath, args, 16 << 20);
    return stderr;
  }
}
