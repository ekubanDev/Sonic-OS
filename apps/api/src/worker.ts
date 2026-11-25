import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AGENT_RUNTIME, AgentRuntime } from './modules/agents/runtime/agent-runtime';
import { createAgentWorker } from './modules/agents/orchestration/worker.factory';
import { AppConfigService } from './config/app-config.service';
import { EvidenceAnchorService } from './modules/evidence-anchor/evidence-anchor.service';
import { OutboxService } from './modules/outbox/outbox.service';
import { MediaService } from './modules/storage/media.service';
import { WorkerModule } from './worker.module';

/**
 * Temporal worker entry point: `pnpm dev:worker` / `node dist/worker.js`.
 * Refuses to start if the configured runtime lacks a capability SONIC relies
 * on (no silent degradation of idempotency or cancellation).
 */
async function main(): Promise<void> {
  const logger = new Logger('Worker');
  const app = await NestFactory.createApplicationContext(WorkerModule, { bufferLogs: false });
  const runtime = app.get<AgentRuntime>(AGENT_RUNTIME);
  const caps = await runtime.capabilities();
  if (!caps.runSubmission || !caps.runStatus || !caps.runStop || !caps.idempotentSubmission) {
    throw new Error(`Runtime "${runtime.name}" lacks required capabilities: ${JSON.stringify(caps)}`);
  }
  const { worker, connection } = await createAgentWorker(app);
  logger.log(`Agent worker started (runtime=${runtime.name})`);

  // Housekeeping: expire abandoned media uploads (presigned URL lapsed >1h ago, never finalised).
  // Safe to run on every worker replica: each upload is locked and re-checked before it is touched.
  const media = app.get(MediaService);
  const sweep = () => media.cleanupAbandoned(200).then(
    (r) => r.expired + r.failed > 0 && logger.log(`media cleanup: ${r.expired} expired, ${r.failed} failed`),
    (e: Error) => logger.warn(`media cleanup skipped: ${e.message}`),
  );
  const sweeper = setInterval(() => void sweep(), 10 * 60_000);
  sweeper.unref();
  void sweep();

  // Transactional outbox: deliver notifications for state changes (at least once, idempotent consumer).
  const outbox = app.get(OutboxService);
  const outboxSweep = () => outbox.dispatch(50).then(
    (r) => (r.delivered > 0 || r.failed > 0) && logger.log(`outbox: ${r.delivered} delivered, ${r.failed} failed`),
    (e: Error) => logger.warn(`outbox dispatch skipped: ${e.message}`),
  );
  const outboxTimer = setInterval(() => void outboxSweep(), 10_000);
  outboxTimer.unref();
  void outboxSweep();

  // Evidence anchoring: write new chain heads to the external write-once store.
  const anchors = app.get(EvidenceAnchorService);
  const anchorSweep = () => anchors.anchorPending(200).then(
    (r) => (r.anchored > 0 || r.skippedInvalid.length > 0) && (r.skippedInvalid.length > 0 ? logger.error(`evidence anchoring: ${r.anchored} anchored, ${r.skippedInvalid.length} chains FAILED verification`) : logger.log(`evidence anchoring: ${r.anchored} anchored`)),
    (e: Error) => logger.warn(`evidence anchoring skipped: ${e.message}`),
  );
  const anchorTimer = setInterval(() => void anchorSweep(), app.get(AppConfigService).get('ANCHOR_INTERVAL_SECONDS') * 1000);
  anchorTimer.unref();
  void anchorSweep();
  const stop = () => {
    clearInterval(sweeper);
    clearInterval(anchorTimer);
    clearInterval(outboxTimer);
    worker.shutdown();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await worker.run();
  await connection.close();
  await app.close();
}

main().catch((e: unknown) => {
  console.error(`[worker] ${(e as Error).message}`);
  process.exit(1);
});
