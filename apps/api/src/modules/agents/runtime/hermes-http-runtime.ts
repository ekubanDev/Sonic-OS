import {
  AgentRuntime, RuntimeCapabilities, RuntimeError, RuntimeRunRequest, RuntimeRunState, RuntimeRunStatus,
} from './agent-runtime';

/**
 * Adapter for the Nous Research Hermes Agent API server.
 *
 * Uses only the documented, versioned surface (verified in the Module 02
 * audit against hermes-agent's docs and gateway/platforms/api_server*.py):
 *   GET  /v1/capabilities          feature discovery (checked before use)
 *   POST /v1/runs                  {input, instructions, model, provider, session_id}
 *                                  + Idempotency-Key header (durable, 24h)
 *   GET  /v1/runs/{id}             status, output, usage, runtime{provider,model}
 *   POST /v1/runs/{id}/stop        cooperative cancellation
 *   GET  /health
 *
 * Security:
 *  - The bearer key authenticates SONIC to its OWN dedicated Hermes instance
 *    (never a personal profile). It is never logged or included in errors.
 *  - Only instructions/input/model/session id are sent: no tenant ids, user
 *    data beyond the task, or SONIC credentials.
 *  - Responses are size-capped and treated as untrusted.
 */
export interface HermesConfig {
  baseUrl: string;
  apiKey: string;
  requestTimeoutMs?: number;
}

const MAX_RESPONSE_BYTES = 1_000_000;
const STATE_MAP: Record<string, RuntimeRunState> = {
  queued: 'queued', claimed: 'queued', started: 'running', running: 'running', stopping: 'running',
  waiting_for_approval: 'waiting_for_approval', completed: 'completed', failed: 'failed',
  cancelled: 'cancelled', interrupted: 'interrupted',
};

export class HermesHttpRuntime implements AgentRuntime {
  readonly name = 'hermes';
  private readonly base: string;

  constructor(private readonly cfg: HermesConfig) {
    this.base = cfg.baseUrl.replace(/\/+$/, '');
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, unknown> }> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.cfg.apiKey}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.cfg.requestTimeoutMs ?? 30_000),
        redirect: 'error',
      });
    } catch (e) {
      throw new RuntimeError(`Hermes unreachable: ${(e as Error).name}`, 'unavailable', true);
    }
    const text = await res.text();
    if (text.length > MAX_RESPONSE_BYTES) throw new RuntimeError('Hermes response too large', 'protocol', false);
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      if (res.ok) throw new RuntimeError('Hermes returned non-JSON', 'protocol', false);
    }
    if (res.status === 401 || res.status === 403) throw new RuntimeError('Hermes rejected credentials', 'rejected', false);
    if (res.status === 404) throw new RuntimeError('Hermes resource not found', 'not_found', false);
    if (res.status === 409) throw new RuntimeError('Hermes idempotency conflict', 'conflict', false);
    if (res.status === 429) throw new RuntimeError('Hermes concurrent-run limit reached', 'rate_limited', true);
    if (res.status >= 500) throw new RuntimeError(`Hermes server error ${res.status}`, 'unavailable', true);
    if (res.status >= 400) throw new RuntimeError(`Hermes rejected request (${res.status})`, 'rejected', false);
    return { status: res.status, json };
  }

  async capabilities(): Promise<RuntimeCapabilities> {
    const { json } = await this.call('GET', '/v1/capabilities');
    const f = (json.features ?? {}) as Record<string, unknown>;
    const idem = (f.runs_idempotency ?? json.runs_idempotency) as { supported?: boolean; durable?: boolean } | undefined;
    return {
      runSubmission: f.run_submission === true,
      runStatus: f.run_status === true,
      runStop: f.run_stop === true,
      idempotentSubmission: idem?.supported === true && idem?.durable === true,
    };
  }

  async startRun(req: RuntimeRunRequest, idempotencyKey: string) {
    const body: Record<string, unknown> = {
      input: req.input,
      instructions: req.instructions,
      session_id: req.sessionId,
    };
    if (req.model) {
      body.model = req.model.model;
      body.provider = req.model.provider;
      if (req.model.reasoningEffort) body.model_options = { reasoning_effort: req.model.reasoningEffort };
    }
    const { json, status } = await this.call('POST', '/v1/runs', body, { 'Idempotency-Key': idempotencyKey });
    const runId = json.run_id;
    if (typeof runId !== 'string' || !runId) throw new RuntimeError('Hermes did not return run_id', 'protocol', false);
    return { runtimeRunId: runId, replayed: status === 202 && json.replayed === true };
  }

  async getRun(runtimeRunId: string): Promise<RuntimeRunStatus> {
    const { json } = await this.call('GET', `/v1/runs/${encodeURIComponent(runtimeRunId)}`);
    const state = STATE_MAP[String(json.status ?? '')];
    if (!state) throw new RuntimeError(`Unknown Hermes run status "${String(json.status).slice(0, 40)}"`, 'protocol', false);
    const u = (json.usage ?? null) as Record<string, number> | null;
    const rt = (json.runtime ?? null) as { provider?: string; model?: string } | null;
    return {
      runtimeRunId,
      state,
      output: typeof json.output === 'string' ? json.output : undefined,
      error: typeof json.error === 'string' ? json.error.slice(0, 1000) : undefined,
      usage: u ? {
        inputTokens: Number(u.input_tokens ?? 0), outputTokens: Number(u.output_tokens ?? 0),
        cacheReadTokens: Number(u.cache_read_tokens ?? 0), cacheWriteTokens: Number(u.cache_write_tokens ?? 0),
      } : undefined,
      served: rt ? { provider: rt.provider, model: rt.model } : undefined,
    };
  }

  async stopRun(runtimeRunId: string): Promise<void> {
    try {
      await this.call('POST', `/v1/runs/${encodeURIComponent(runtimeRunId)}/stop`, {});
    } catch (e) {
      if (e instanceof RuntimeError && e.code === 'not_found') return; // already gone
      throw e;
    }
  }

  async health(): Promise<{ ok: boolean; detail: string }> {
    try {
      const caps = await this.capabilities();
      const ok = caps.runSubmission && caps.runStatus && caps.runStop && caps.idempotentSubmission;
      return { ok, detail: ok ? 'hermes api server ready' : `missing capabilities: ${JSON.stringify(caps)}` };
    } catch (e) {
      return { ok: false, detail: (e as Error).message };
    }
  }
}
