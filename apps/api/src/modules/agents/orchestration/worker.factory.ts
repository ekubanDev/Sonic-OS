import type { INestApplicationContext } from '@nestjs/common';
import { NativeConnection, Worker } from '@temporalio/worker';
import { AppConfigService } from '../../../config/app-config.service';
import { ProductionActivities } from '../../production/orchestration/production-activities';
import { AgentActivities } from './activities';

/**
 * Builds a Temporal worker for agent workflows from a Nest application
 * context, so activities get the same validated config, RLS-scoped database
 * access and runtime adapter as the rest of SONIC.
 */
export async function createAgentWorker(
  app: INestApplicationContext,
  overrides: { taskQueue?: string; workflowBundlePath?: string; shutdownGraceTime?: string } = {},
) {
  const config = app.get(AppConfigService);
  const connection = await NativeConnection.connect({ address: config.get('TEMPORAL_ADDRESS') });
  const worker = await Worker.create({
    connection,
    namespace: config.get('TEMPORAL_NAMESPACE'),
    taskQueue: overrides.taskQueue ?? config.get('TEMPORAL_TASK_QUEUE'),
    // Workflow code runs in Temporal's deterministic sandbox: either bundled on
    // start from source, or a prebuilt bundle (used by tests; see global-setup).
    ...(overrides.workflowBundlePath
      ? { workflowBundle: { codePath: overrides.workflowBundlePath } }
      : { workflowsPath: require.resolve('./workflows') }),
    // Agent orchestration and music production run on the same worker and task queue.
    activities: { ...app.get(AgentActivities).toActivities(), ...app.get(ProductionActivities, { strict: false }).toActivities() },
    maxConcurrentActivityTaskExecutions: 20,
    shutdownGraceTime: (overrides.shutdownGraceTime ?? '10s') as '10s',
  });
  return { worker, connection };
}
