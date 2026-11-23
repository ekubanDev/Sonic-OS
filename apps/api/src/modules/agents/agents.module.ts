import { Module } from '@nestjs/common';
import { AgentRunsService } from './agent-runs.service';
import {
  AgentBudgetController, AgentLogsController, AgentRunsController, AgentsController, AgentTasksController, AgentWorkflowsController,
  ApprovalsController,
} from './agents.controllers';
import { AgentsCoreModule } from './agents-core.module';
import { ApprovalsService } from './approvals.service';

/** HTTP surface of the Agent Control Center (API process). */
@Module({
  imports: [AgentsCoreModule],
  providers: [AgentRunsService, ApprovalsService],
  exports: [AgentRunsService],
  controllers: [
    AgentsController, AgentRunsController, AgentTasksController, AgentWorkflowsController, AgentLogsController,
    ApprovalsController, AgentBudgetController,
  ],
})
export class AgentsModule {}
