import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { createAgentWorker } from '../../src/modules/agents/orchestration/worker.factory';
import { AGENT_RUNTIME } from '../../src/modules/agents/runtime/agent-runtime';
import { FakeAgentRuntime } from '../../src/modules/agents/runtime/fake-runtime';
import { bearer, Session, TestApp } from './app';

export interface AgentHarness {
  fake: FakeAgentRuntime;
  startWorker: (opts?: { shutdownGraceTime?: string }) => Promise<void>;
  stopWorker: () => Promise<void>;
  shutdownRuntime: () => Promise<void>;
}

let runtimeInstalled = false;

/** Runs a real Temporal worker (dev server, sonic-test namespace) in-process against the test app. */
export function agentHarness(t: () => TestApp): AgentHarness {
  let worker: Worker | undefined;
  let running: Promise<void> | undefined;
  let close: (() => Promise<void>) | undefined;
  return {
    get fake() {
      return t().app.get<FakeAgentRuntime>(AGENT_RUNTIME);
    },
    async startWorker(opts: { shutdownGraceTime?: string } = {}) {
      if (!runtimeInstalled) {
        // Quiet SDK logs in tests; must precede any worker/connection creation.
        try {
          Runtime.install({ logger: new DefaultLogger('WARN') });
        } catch {
          /* already installed in this process */
        }
        runtimeInstalled = true;
      }
      const w = await createAgentWorker(t().app, { workflowBundlePath: process.env.SONIC_TEST_WORKFLOW_BUNDLE, shutdownGraceTime: opts.shutdownGraceTime ?? '1s' });
      worker = w.worker;
      close = () => w.connection.close();
      running = worker.run();
    },
    async stopWorker() {
      if (!worker) return;
      worker.shutdown();
      await running;
      await close?.();
      worker = undefined;
    },
    /** Releases the native Temporal runtime so Jest can exit. Call once in afterAll. */
    async shutdownRuntime() {
      await Runtime.instance().shutdown();
    },
  };
}

type RunView = { id: string; status: string; result: unknown; error: unknown; tasks: { id: string; stepKey: string; status: string; statusReason: string | null; agentKey: string }[]; approvals: { id: string; kind: string; status: string }[] };

/** Polls a run until `until` holds (default: terminal), failing after `timeoutMs`. */
export async function waitForRun(
  t: TestApp, s: Session, runId: string,
  until: (r: RunView) => boolean = (r) => ['completed', 'completed_with_errors', 'failed', 'cancelled'].includes(r.status),
  timeoutMs = 30_000,
): Promise<RunView> {
  const deadline = Date.now() + timeoutMs;
  let last: RunView | undefined;
  while (Date.now() < deadline) {
    const res = await t.http.get(`/api/v1/agent-runs/${runId}`).set(...bearer(s));
    last = res.body as RunView;
    if (res.status === 200 && until(last)) return last;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Run ${runId} did not reach expected state; last status=${last?.status} tasks=${JSON.stringify(last?.tasks?.map((x) => [x.stepKey, x.status, x.statusReason]))}`);
}
