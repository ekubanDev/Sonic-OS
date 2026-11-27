import {
  Body, Controller, DefaultValuePipe, Get, Headers, HttpCode, HttpStatus, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query, Res,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Errors } from '../../common/errors';
import { Auth, AuthContext, ClientInfo, ClientMeta } from '../../common/request-context';
import { DatabaseService } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { RequirePermissions } from '../rbac/permissions';
import { AgentRunsService } from './agent-runs.service';
import { ApprovalDecisionDto, CreateAgentRunDto, IDEMPOTENCY_KEY_RE, UpdateBudgetDto } from './agents.dto';
import { ApprovalsService } from './approvals.service';
import { BudgetService, USD } from './budget.service';
import { AgentRegistryService } from './registry.service';

const clamp = (n: number, max = 200) => Math.min(Math.max(n, 1), max);
const RUN_STATUSES = new Set(['pending', 'planning', 'awaiting_approval', 'running', 'completed', 'completed_with_errors', 'failed', 'cancelled']);

@Controller('agents')
export class AgentsController {
  constructor(private readonly db: DatabaseService, private readonly registry: AgentRegistryService) {}

  @Get()
  @RequirePermissions('agents:read')
  list(@Auth() auth: AuthContext) {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, (tx) => this.registry.list(tx));
  }
}

@Controller('agent-runs')
export class AgentRunsController {
  constructor(private readonly runs: AgentRunsService) {}

  /**
   * Starts a run. Send `Idempotency-Key` to make retries safe: the same key
   * returns the original run (HTTP 200) instead of starting another.
   */
  @Post()
  @RequirePermissions('agents:run')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  async create(
    @Auth() auth: AuthContext,
    @Body() dto: CreateAgentRunDto,
    @Headers('idempotency-key') key: string | undefined,
    @ClientInfo() client: ClientMeta,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (key !== undefined && !IDEMPOTENCY_KEY_RE.test(key)) throw Errors.badRequest('Idempotency-Key must be 8-200 characters of [A-Za-z0-9_.:-]');
    const { run, replayed } = await this.runs.create(auth, dto, key ?? null, client);
    res.status(replayed ? HttpStatus.OK : HttpStatus.CREATED);
    if (replayed) res.setHeader('Idempotency-Replayed', 'true');
    return run;
  }

  @Get()
  @RequirePermissions('agents:read')
  list(@Auth() auth: AuthContext, @Query('status') status?: string, @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit = 50) {
    if (status && !RUN_STATUSES.has(status)) throw Errors.badRequest('Unknown status');
    return this.runs.list(auth, { status, limit: clamp(limit) });
  }

  @Get(':id')
  @RequirePermissions('agents:read')
  get(@Auth() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.get(auth, id);
  }

  @Get(':id/events')
  @RequirePermissions('agent_logs:read')
  events(@Auth() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.events(auth, id);
  }

  @Get(':id/evidence')
  @RequirePermissions('agent_logs:read')
  evidence(@Auth() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.verifyEvidence(auth, id);
  }

  @Get(':id/live')
  @RequirePermissions('agents:read')
  live(@Auth() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.liveStatus(auth, id);
  }

  @Post(':id/cancel')
  @RequirePermissions('agents:run')
  @HttpCode(HttpStatus.ACCEPTED)
  cancel(@Auth() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() client: ClientMeta) {
    return this.runs.cancel(auth, id, client);
  }
}

@Controller('agent-tasks')
export class AgentTasksController {
  constructor(private readonly runs: AgentRunsService) {}

  @Get(':id')
  @RequirePermissions('agents:read')
  get(@Auth() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.runs.task(auth, id);
  }
}

@Controller('agent-workflows')
export class AgentWorkflowsController {
  constructor(private readonly runs: AgentRunsService) {}

  @Get()
  @RequirePermissions('agents:read')
  list(@Auth() auth: AuthContext, @Query('runId') runId?: string, @Query('limit', new DefaultValuePipe(100), ParseIntPipe) limit = 100) {
    if (runId && !/^[0-9a-f-]{36}$/i.test(runId)) throw Errors.badRequest('runId must be a UUID');
    return this.runs.workflows(auth, runId, clamp(limit));
  }
}

@Controller('agent-logs')
export class AgentLogsController {
  constructor(private readonly runs: AgentRunsService) {}

  @Get()
  @RequirePermissions('agent_logs:read')
  list(
    @Auth() auth: AuthContext,
    @Query('runId') runId?: string,
    @Query('level') level?: string,
    @Query('limit', new DefaultValuePipe(100), ParseIntPipe) limit = 100,
  ) {
    if (runId && !/^[0-9a-f-]{36}$/i.test(runId)) throw Errors.badRequest('runId must be a UUID');
    if (level && !['debug', 'info', 'warn', 'error'].includes(level)) throw Errors.badRequest('Unknown level');
    return this.runs.logs(auth, { runId, level, limit: clamp(limit, 500) });
  }
}

@Controller('approvals')
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  @RequirePermissions('agents:read')
  list(@Auth() auth: AuthContext, @Query('status') status?: string, @Query('limit', new DefaultValuePipe(100), ParseIntPipe) limit = 100) {
    if (status && !['pending', 'approved', 'rejected', 'expired', 'cancelled'].includes(status)) throw Errors.badRequest('Unknown status');
    return this.approvals.list(auth, status, clamp(limit));
  }

  @Post(':id/decision')
  @RequirePermissions('approvals:decide')
  @HttpCode(HttpStatus.OK)
  decide(@Auth() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ApprovalDecisionDto, @ClientInfo() client: ClientMeta) {
    return this.approvals.decide(auth, id, dto.decision, dto.comment, client);
  }
}

@Controller('agent-budget')
export class AgentBudgetController {
  constructor(private readonly db: DatabaseService, private readonly budget: BudgetService, private readonly audit: AuditService) {}

  @Get()
  @RequirePermissions('budgets:read')
  get(@Auth() auth: AuthContext) {
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const status = await this.budget.status(tx, auth.tenantId!);
      const reservations = await tx.many(
        `SELECT b.id, b.run_id AS "runId", b.task_id AS "taskId", b.production_job_id AS "productionJobId", b.generation_request_id AS "generationRequestId", b.amount_micros AS "amountMicros", b.actual_micros AS "actualMicros",
                b.status, b.created_at AS "createdAt", b.settled_at AS "settledAt"
           FROM budget_reservations b ORDER BY b.created_at DESC LIMIT 50`,
      );
      const usageByModel = await tx.many(
        `SELECT runtime, provider, model, count(*)::int AS calls, sum(input_tokens)::bigint AS "inputTokens",
                sum(output_tokens)::bigint AS "outputTokens", sum(cost_micros)::bigint AS "costMicros"
           FROM model_usage WHERE created_at >= date_trunc('month', now())
          GROUP BY runtime, provider, model ORDER BY sum(cost_micros) DESC`,
      );
      return { ...status, reservations, usageByModel };
    });
  }

  @Put()
  @RequirePermissions('budgets:manage')
  update(@Auth() auth: AuthContext, @Body() dto: UpdateBudgetDto, @ClientInfo() client: ClientMeta) {
    if (dto.perRunLimitUsd > dto.monthlyLimitUsd) throw Errors.badRequest('Per-run limit cannot exceed the monthly limit');
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, async (tx) => {
      const before = await this.budget.ensurePolicy(tx, auth.tenantId!);
      const policy = await this.budget.updatePolicy(tx, auth.tenantId!, auth.userId, {
        monthlyLimitMicros: Math.round(dto.monthlyLimitUsd * USD),
        perRunLimitMicros: Math.round(dto.perRunLimitUsd * USD),
        approvalThresholdMicros: Math.round(dto.approvalThresholdUsd * USD),
      });
      await this.audit.record(tx, {
        action: 'budget.updated', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'budget_policy', targetId: policy.id,
        metadata: { before, after: policy }, client,
      });
      return policy;
    });
  }
}
