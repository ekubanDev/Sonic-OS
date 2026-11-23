import { Module } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service';
import { BudgetService } from './budget.service';
import { EvidenceService } from './evidence.service';
import { AgentActivities } from './orchestration/activities';
import { TemporalService } from './orchestration/temporal.service';
import { AgentRegistryService } from './registry.service';
import { AGENT_RUNTIME, AgentRuntime } from './runtime/agent-runtime';
import { FakeAgentRuntime } from './runtime/fake-runtime';
import { HermesHttpRuntime } from './runtime/hermes-http-runtime';

/** Selects the runtime adapter from configuration. Business code only sees AgentRuntime. */
export function runtimeFactory(config: AppConfigService): AgentRuntime {
  if (config.get('AGENT_RUNTIME') === 'hermes') {
    return new HermesHttpRuntime({ baseUrl: config.get('HERMES_API_URL')!, apiKey: config.get('HERMES_API_KEY')! });
  }
  return new FakeAgentRuntime();
}

/**
 * Domain services shared by the API process and the worker process.
 * (The worker additionally runs AgentActivities on a Temporal worker.)
 */
@Module({
  providers: [
    { provide: AGENT_RUNTIME, inject: [AppConfigService], useFactory: runtimeFactory },
    AgentRegistryService,
    BudgetService,
    EvidenceService,
    AgentActivities,
    TemporalService,
  ],
  exports: [AGENT_RUNTIME, AgentRegistryService, BudgetService, EvidenceService, AgentActivities, TemporalService],
})
export class AgentsCoreModule {}
