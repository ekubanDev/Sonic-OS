import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, UseInterceptors } from '@nestjs/common';
import { Errors } from '../../common/errors';
import { IdempotencyInterceptor } from '../../common/idempotency.interceptor';
import { Auth, AuthContext, ClientInfo, ClientMeta } from '../../common/request-context';
import { RequirePermissions } from '../rbac/permissions';
import { CancelProductionDto, CreateProductionJobDto, ProductionDecisionDto, SelectOutputDto, StartProductionDto } from './production-jobs.dto';
import { ProductionJobsService } from './production-jobs.service';
import { ProductionReportService } from './production-report.service';

const STATUS_RE = /^[a-z_]{3,30}$/;

@Controller('production/jobs')
@UseInterceptors(IdempotencyInterceptor)
export class ProductionJobsController {
  constructor(private readonly jobs: ProductionJobsService, private readonly report: ProductionReportService) {}

  @Get() @RequirePermissions('production:read')
  list(@Auth() a: AuthContext, @Query('status') status?: string) {
    if (status && !STATUS_RE.test(status)) throw Errors.badRequest('Unknown status');
    return this.jobs.list(a, status);
  }

  @Get(':id') @RequirePermissions('production:read')
  get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.jobs.get(a, id); }

  /** The deterministic production report (no model involved). */
  @Get(':id/report') @RequirePermissions('production:read')
  getReport(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.report.build(a, id); }

  @Post() @RequirePermissions('production:write')
  create(@Auth() a: AuthContext, @Body() d: CreateProductionJobDto, @Headers('idempotency-key') key: string | undefined, @ClientInfo() c: ClientMeta) {
    if (key !== undefined && !/^[A-Za-z0-9_.:-]{8,200}$/.test(key)) throw Errors.badRequest('Idempotency-Key must be 8-200 characters of [A-Za-z0-9_.:-]');
    return this.jobs.create(a, d, key ?? null, c);
  }

  /** Starts (or, for a job that needs revision, restarts) production. Spending still needs a human plan approval. */
  @Post(':id/start') @RequirePermissions('production:write') @HttpCode(HttpStatus.ACCEPTED)
  start(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: StartProductionDto, @ClientInfo() c: ClientMeta) { return this.jobs.start(a, id, d.revisionNotes, c); }

  /** A human decision on the plan or the final result. The database re-checks permission, stage and separation of duties. */
  @Post(':id/decisions') @RequirePermissions('production:approve') @HttpCode(HttpStatus.OK)
  decide(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: ProductionDecisionDto, @ClientInfo() c: ClientMeta) { return this.jobs.decide(a, id, d, c); }

  @Post(':id/cancel') @RequirePermissions('production:write') @HttpCode(HttpStatus.ACCEPTED)
  cancel(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: CancelProductionDto, @ClientInfo() c: ClientMeta) { return this.jobs.cancel(a, id, d.reason, c); }

  @Post(':id/outputs/:outputId/selection') @RequirePermissions('production:write') @HttpCode(HttpStatus.OK)
  select(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('outputId', ParseUUIDPipe) outputId: string, @Body() d: SelectOutputDto, @ClientInfo() c: ClientMeta) {
    return this.jobs.selectOutput(a, id, outputId, d.selected, c);
  }
}
