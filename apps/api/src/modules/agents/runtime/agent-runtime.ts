/**
 * Provider-independent agent runtime port.
 *
 * Business code (orchestration, policy, budgets) depends only on this
 * interface. Implementations:
 *  - HermesHttpRuntime — Nous Research Hermes Agent via its API server
 *    (`/v1/runs`, `/v1/runs/{id}`, `/v1/runs/{id}/stop`, `/v1/capabilities`).
 *  - FakeAgentRuntime  — deterministic, in-memory; used by tests and local dev.
 *
 * The contract deliberately mirrors what Hermes really offers (verified
 * against its docs/source in the Module 02 audit): asynchronous runs with an
 * idempotency key, polling for status, cooperative stop, token usage and the
 * provider/model that actually served the run. Hermes has no native
 * structured-output mode, so structured output is a SONIC concern
 * (prompting.ts + output-validator.ts), not a runtime one.
 */

export interface ModelSelection {
  provider: string;
  model: string;
  /** Sent per request where the runtime supports it (Hermes: model_options.reasoning_effort). Bounds thinking spend. */
  reasoningEffort?: 'low' | 'medium' | 'high';
}

export interface RuntimeRunRequest {
  /** Trusted, SONIC-authored instructions (layered onto the runtime's system prompt). */
  instructions: string;
  /** The user turn: task input and tool results wrapped as untrusted data. */
  input: string;
  /** Concrete model; null lets the runtime use its configured default. */
  model: ModelSelection | null;
  /** Fresh per attempt so no conversational memory crosses tasks or tenants. */
  sessionId: string;
  /** Correlation only. Never forwarded to remote runtimes. */
  metadata: { tenantId: string; runId: string; taskId: string; attemptId: string; agentKey: string; purpose: string };
}

export type RuntimeRunState =
  | 'queued'
  | 'running'
  | 'waiting_for_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export const TERMINAL_RUNTIME_STATES: ReadonlySet<RuntimeRunState> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface RuntimeRunStatus {
  runtimeRunId: string;
  state: RuntimeRunState;
  output?: string;
  error?: string;
  usage?: TokenUsage;
  /** Provider/model that actually served the run (may differ after fallback). */
  served?: { provider?: string; model?: string };
}

export interface RuntimeCapabilities {
  runSubmission: boolean;
  runStatus: boolean;
  runStop: boolean;
  idempotentSubmission: boolean;
}

export interface AgentRuntime {
  readonly name: string;
  capabilities(): Promise<RuntimeCapabilities>;
  /** Idempotent: the same key returns the same remote run (no double execution or spend). */
  startRun(request: RuntimeRunRequest, idempotencyKey: string): Promise<{ runtimeRunId: string; replayed: boolean }>;
  getRun(runtimeRunId: string): Promise<RuntimeRunStatus>;
  stopRun(runtimeRunId: string): Promise<void>;
  health(): Promise<{ ok: boolean; detail: string }>;
}

/** Thrown by runtimes. `retryable` drives Temporal's retry behaviour. */
export class RuntimeError extends Error {
  constructor(
    message: string,
    readonly code: 'unavailable' | 'rate_limited' | 'rejected' | 'not_found' | 'conflict' | 'protocol',
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'RuntimeError';
  }
}

export const AGENT_RUNTIME = Symbol('AGENT_RUNTIME');
