import { plainToInstance, Transform } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUrl,
  Max,
  Min,
  MinLength,
  validateSync,
} from 'class-validator';

const toBool = ({ value }: { value: unknown }): unknown =>
  value === undefined || value === '' ? undefined : String(value).toLowerCase() === 'true';

/**
 * Schema for every environment variable the API reads. The process refuses to
 * start if anything is missing or malformed. This is a deliberate fail-fast
 * choice: a misconfigured auth service is worse than an unavailable one.
 */
export class EnvironmentVariables {
  @IsIn(['development', 'test', 'production'])
  NODE_ENV: 'development' | 'test' | 'production' = 'development';

  @Transform(({ value }) => Number(value ?? 3000))
  @IsInt()
  API_PORT = 3000;

  @IsUrl({ require_tld: false })
  APP_WEB_URL!: string;

  @IsString()
  DATABASE_URL!: string;

  @IsString()
  @MinLength(32, { message: 'JWT_SECRET must be at least 32 characters of random data' })
  JWT_SECRET!: string;

  @IsString()
  JWT_ISSUER = 'sonic-os';

  @IsString()
  JWT_AUDIENCE = 'sonic-os-api';

  @Transform(({ value }) => Number(value ?? 900))
  @IsInt()
  @Min(60)
  @Max(3600)
  ACCESS_TOKEN_TTL_SECONDS = 900;

  @Transform(({ value }) => Number(value ?? 7))
  @IsInt()
  @Min(1)
  REFRESH_TOKEN_IDLE_DAYS = 7;

  @Transform(({ value }) => Number(value ?? 30))
  @IsInt()
  @Min(1)
  REFRESH_TOKEN_ABSOLUTE_DAYS = 30;

  @Transform(toBool)
  @IsBoolean()
  COOKIE_SECURE = true;

  @Transform(({ value }) => Number(value ?? 19456))
  @IsInt()
  @Min(8192)
  ARGON2_MEMORY_KIB = 19456;

  @Transform(({ value }) => Number(value ?? 2))
  @IsInt()
  @Min(1)
  ARGON2_TIME_COST = 2;

  @Transform(({ value }) => Number(value ?? 1))
  @IsInt()
  @Min(1)
  ARGON2_PARALLELISM = 1;

  @IsString()
  SMTP_HOST = 'localhost';

  @Transform(({ value }) => Number(value ?? 1025))
  @IsInt()
  SMTP_PORT = 1025;

  @Transform(toBool)
  @IsBoolean()
  SMTP_SECURE = false;

  @IsOptional()
  @IsString()
  SMTP_USER?: string;

  @IsOptional()
  @IsString()
  SMTP_PASSWORD?: string;

  @IsString()
  MAIL_FROM = 'SONIC OS <no-reply@sonic.local>';

  @Transform(toBool)
  @IsBoolean()
  THROTTLE_ENABLED = true;

  @IsOptional()
  @IsString()
  CORS_ORIGINS?: string;

  /**
   * Express `trust proxy` value. Determines which X-Forwarded-For hop is used
   * as the client IP for rate limiting and audit logs. Default trusts only a
   * loopback proxy (e.g. the Vite dev proxy). Set to the number of hops or the
   * proxy CIDRs in production; never `true` behind an untrusted edge.
   */
  @IsString()
  TRUST_PROXY = 'loopback';

  @IsIn(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
  LOG_LEVEL = 'info';

  // ------------------------------------------------ Module 02: agents ---
  @IsString()
  TEMPORAL_ADDRESS = 'localhost:7233';

  @IsString()
  TEMPORAL_NAMESPACE = 'sonic';

  @IsString()
  TEMPORAL_TASK_QUEUE = 'sonic-agents';

  /** `fake` = deterministic in-process runtime (tests/offline); `hermes` = Hermes API server. */
  @IsIn(['fake', 'hermes'])
  AGENT_RUNTIME: 'fake' | 'hermes' = 'fake';

  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  HERMES_API_URL?: string;

  @IsOptional()
  @IsString()
  HERMES_API_KEY?: string;

  /** JSON: logical route → {provider, model}, e.g. {"reasoning":{"provider":"anthropic","model":"…"}}. */
  @IsOptional()
  @IsString()
  AGENT_MODEL_ROUTES?: string;

  /** JSON: "provider/model" → {inputPerMTok, outputPerMTok, …} in USD per 1M tokens. */
  @IsOptional()
  @IsString()
  MODEL_PRICING_JSON?: string;

  @Transform(({ value }) => Number(value ?? 10))
  @Min(0)
  AGENT_FALLBACK_INPUT_USD_PER_MTOK = 10;

  @Transform(({ value }) => Number(value ?? 40))
  @Min(0)
  AGENT_FALLBACK_OUTPUT_USD_PER_MTOK = 40;

  @Transform(({ value }) => Number(value ?? 25))
  @Min(0)
  AGENT_DEFAULT_MONTHLY_BUDGET_USD = 25;

  @Transform(({ value }) => Number(value ?? 3))
  @Min(0)
  AGENT_DEFAULT_PER_RUN_BUDGET_USD = 3;

  @Transform(({ value }) => Number(value ?? 1))
  @Min(0)
  AGENT_DEFAULT_APPROVAL_THRESHOLD_USD = 1;

  @Transform(({ value }) => Number(value ?? 1440))
  @IsInt()
  @Min(1)
  AGENT_APPROVAL_TIMEOUT_MINUTES = 1440;

  @Transform(({ value }) => Number(value ?? 15))
  @IsInt()
  @Min(1)
  AGENT_HEARTBEAT_SECONDS = 15;

  @Transform(({ value }) => Number(value ?? 1000))
  @IsInt()
  @Min(50)
  AGENT_POLL_INTERVAL_MS = 1000;

  /** Exposure control: maximum simultaneously active (non-terminal) agent runs per workspace. */
  @Transform(({ value }) => Number(value ?? 5))
  @IsInt()
  @Min(1)
  AGENT_MAX_ACTIVE_RUNS_PER_TENANT = 5;

  /** Exposure control: refuse to send a prompt larger than this many characters (bounds input spend). */
  @Transform(({ value }) => Number(value ?? 150000))
  @IsInt()
  @Min(1000)
  AGENT_MAX_PROMPT_CHARS = 150000;

  // ------------------------------------------------ Module 03: storage ---
  /** `s3` = any S3-compatible store (MinIO locally); `fake` = in-memory (unit tests only). */
  @IsIn(['s3', 'fake'])
  STORAGE_PROVIDER: 's3' | 'fake' = 's3';

  @IsOptional()
  @IsUrl({ require_tld: false, require_protocol: true })
  S3_ENDPOINT?: string;

  @IsString()
  S3_REGION = 'us-east-1';

  @IsString()
  S3_BUCKET = 'sonic-media';

  @IsOptional()
  @IsString()
  S3_ACCESS_KEY?: string;

  @IsOptional()
  @IsString()
  S3_SECRET_KEY?: string;

  @Transform(toBool)
  @IsBoolean()
  S3_FORCE_PATH_STYLE = true;

  @Transform(({ value }) => Number(value ?? 900))
  @IsInt()
  @Min(30)
  @Max(3600)
  MEDIA_UPLOAD_URL_TTL_SECONDS = 900;

  @Transform(({ value }) => Number(value ?? 300))
  @IsInt()
  @Min(10)
  @Max(900)
  MEDIA_DOWNLOAD_URL_TTL_SECONDS = 300;

  /** Separate bucket with Object Lock (write-once) for evidence-chain anchors. */
  @IsString()
  S3_ANCHOR_BUCKET = 'sonic-anchors';

  /** COMPLIANCE cannot be shortened or removed by anyone (use in production); GOVERNANCE can be bypassed by privileged users (local dev). */
  @IsIn(['GOVERNANCE', 'COMPLIANCE'])
  ANCHOR_LOCK_MODE: 'GOVERNANCE' | 'COMPLIANCE' = 'GOVERNANCE';

  @Transform(({ value }) => Number(value ?? 1))
  @IsInt()
  @Min(1)
  ANCHOR_RETENTION_DAYS = 1;

  @Transform(({ value }) => Number(value ?? 300))
  @IsInt()
  @Min(10)
  ANCHOR_INTERVAL_SECONDS = 300;

  /** Global ceiling; per-kind limits in media-policy.ts are always lower or equal. */
  @Transform(({ value }) => Number(value ?? 5368709120))
  @IsInt()
  @Min(1024)
  MEDIA_MAX_BYTES = 5368709120;

  // ---- Module 04: audio tooling (ffmpeg/ffprobe must be installed on the worker host)
  @IsString() @IsNotEmpty()
  FFMPEG_PATH = 'ffmpeg';

  @IsString() @IsNotEmpty()
  FFPROBE_PATH = 'ffprobe';

  /** Hard wall-clock limit for one ffmpeg/ffprobe run. Provider output is untrusted input to these tools. */
  @Transform(({ value }) => Number(value ?? 120))
  @IsInt() @Min(5) @Max(3600)
  AUDIO_PROCESS_TIMEOUT_SECONDS = 120;

  /** Refuse to process files larger than this (bytes). */
  @Transform(({ value }) => Number(value ?? 268435456))
  @IsInt() @Min(1024)
  AUDIO_MAX_INPUT_BYTES = 268435456;

  /** How long a production waits for a human plan approval or final review before returning the job for revision. */
  @Transform(({ value }) => Number(value ?? 259200))
  @IsInt() @Min(5) @Max(2_592_000)
  PRODUCTION_APPROVAL_TIMEOUT_SECONDS = 259200;

  /** Comma-separated music providers to enable. Only keys with an adapter are accepted ('simulated' = the labelled test double). */
  @IsString() @IsNotEmpty()
  MUSIC_PROVIDERS = 'simulated';
}

/** Placeholder fragments from .env.example that must never reach runtime. */
const PLACEHOLDER_MARKERS = ['replace-with', 'replace-this', 'changeme'];

export function validateEnv(raw: Record<string, unknown>): EnvironmentVariables {
  const env = plainToInstance(EnvironmentVariables, raw, { exposeDefaultValues: true });
  const errors = validateSync(env, { skipMissingProperties: false, whitelist: false });
  const problems = errors.flatMap((e) => Object.values(e.constraints ?? {}));

  if (PLACEHOLDER_MARKERS.some((m) => env.JWT_SECRET?.includes(m))) {
    problems.push('JWT_SECRET still contains the .env.example placeholder; generate a real secret');
  }
  if (PLACEHOLDER_MARKERS.some((m) => env.DATABASE_URL?.includes(m))) {
    problems.push('DATABASE_URL still contains a placeholder password');
  }
  if (env.NODE_ENV === 'production' && !env.COOKIE_SECURE) {
    problems.push('COOKIE_SECURE must be true in production');
  }
  if (env.AGENT_RUNTIME === 'hermes' && (!env.HERMES_API_URL || !env.HERMES_API_KEY)) {
    problems.push('AGENT_RUNTIME=hermes requires HERMES_API_URL and HERMES_API_KEY');
  }
  if (env.HERMES_API_KEY && env.HERMES_API_KEY.length < 24) {
    problems.push('HERMES_API_KEY must be at least 24 characters');
  }
  for (const k of ['AGENT_MODEL_ROUTES', 'MODEL_PRICING_JSON'] as const) {
    const v = env[k];
    if (v) {
      try {
        JSON.parse(v);
      } catch {
        problems.push(`${k} must be valid JSON`);
      }
    }
  }
  if (env.STORAGE_PROVIDER === 's3' && (!env.S3_ACCESS_KEY || !env.S3_SECRET_KEY)) {
    problems.push('STORAGE_PROVIDER=s3 requires S3_ACCESS_KEY and S3_SECRET_KEY');
  }
  if (env.NODE_ENV === 'production' && (env.ANCHOR_LOCK_MODE !== 'COMPLIANCE' || env.ANCHOR_RETENTION_DAYS < 365)) {
    problems.push('production requires ANCHOR_LOCK_MODE=COMPLIANCE and ANCHOR_RETENTION_DAYS >= 365 (evidence anchors must be tamper-proof)');
  }
  if (env.NODE_ENV === 'production' && env.STORAGE_PROVIDER === 'fake') {
    problems.push('STORAGE_PROVIDER=fake is not allowed in production');
  }
  if (env.REFRESH_TOKEN_IDLE_DAYS > env.REFRESH_TOKEN_ABSOLUTE_DAYS) {
    problems.push('REFRESH_TOKEN_IDLE_DAYS cannot exceed REFRESH_TOKEN_ABSOLUTE_DAYS');
  }

  if (problems.length > 0) {
    // Only variable names / rule messages are reported, never values.
    throw new Error(`Invalid environment configuration:\n - ${problems.join('\n - ')}`);
  }
  return env;
}
