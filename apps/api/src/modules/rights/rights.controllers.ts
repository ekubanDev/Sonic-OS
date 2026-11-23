import {
  Body, Controller, DefaultValuePipe, Get, Headers, HttpCode, HttpStatus, Param, ParseIntPipe, ParseUUIDPipe, Patch, Post, Query, Res, UseInterceptors,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { Errors } from '../../common/errors';
import { IdempotencyInterceptor } from '../../common/idempotency.interceptor';
import { Auth, AuthContext, ClientInfo, ClientMeta } from '../../common/request-context';
import { ClearanceService } from '../clearance/clearance.service';
import { OriginalityService } from '../originality/originality.service';
import { RequirePermissions } from '../rbac/permissions';
import {
  CreateAgreementDto, CreateClaimDto, CreateConsentDto, CreateContributionDto, CreateDisputeDto, CreateEvidenceDto, CreateGrantDto, CreateHolderDto, CreateModelLicenseDto,
  CreateProvenanceDto, CreateSplitDto, DeclareSampleDto, EnsureSubjectDto, EvaluateClearanceDto, ResolveDisputeDto, ReviewClearanceDto, RunAssessmentDto, UpdateHolderDto, UpdateSampleDto,
} from './rights.dto';
import { RightsVerifierService } from './rights-verifier.service';
import { RightsService } from './rights.service';

const uuidOpt = (v?: string) => { if (v && !/^[0-9a-f-]{36}$/i.test(v)) throw Errors.badRequest('Invalid id filter'); return v; };
const oneOf = (v: string | undefined, allowed: string[]) => { if (v && !allowed.includes(v)) throw Errors.badRequest('Unknown filter value'); return v; };
const lim = (n: number) => Math.min(Math.max(n, 1), 200);

@Controller('rights/subjects')
@UseInterceptors(IdempotencyInterceptor)
export class RightsSubjectsController {
  constructor(private readonly r: RightsService, private readonly clearance: ClearanceService, private readonly verifier: RightsVerifierService) {}
  /**
   * Starts the Rights Verifier agent for this item. Its output is ADVISORY: it never changes rights data,
   * clearances or releases. Needs agents:run to start and rights:read (the agent's own requirement).
   */
  @Post(':id/agent-review') @RequirePermissions('agents:run', 'rights:read') @Throttle({ default: { limit: 10, ttl: 60_000 } })
  async startAgentReview(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Headers('idempotency-key') key: string | undefined, @ClientInfo() c: ClientMeta, @Res({ passthrough: true }) res: Response) {
    if (key !== undefined && !/^[A-Za-z0-9_.:-]{8,200}$/.test(key)) throw Errors.badRequest('Idempotency-Key must be 8-200 characters of [A-Za-z0-9_.:-]');
    const { run, replayed } = await this.verifier.start(a, id, key ?? null, c);
    res.status(replayed ? HttpStatus.OK : HttpStatus.CREATED);
    if (replayed) res.setHeader('Idempotency-Replayed', 'true');
    return run;
  }
  @Get(':id/agent-reviews') @RequirePermissions('rights:read', 'agents:read') agentReviews(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.verifier.list(a, id); }
  @Post() @RequirePermissions('rights:write') ensure(@Auth() a: AuthContext, @Body() d: EnsureSubjectDto, @ClientInfo() c: ClientMeta) { return this.r.ensureSubject(a, d, c); }
  @Get(':id') @RequirePermissions('rights:read') get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.r.subject(a, id); }
  @Get(':id/clearance') @RequirePermissions('rights:read') clearanceFor(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.clearance.forSubject(a, id); }
}

@Controller('rights/holders')
@UseInterceptors(IdempotencyInterceptor)
export class HoldersController {
  constructor(private readonly r: RightsService) {}
  @Get() @RequirePermissions('rights:read') list(@Auth() a: AuthContext) { return this.r.listHolders(a); }
  @Post() @RequirePermissions('rights:write') create(@Auth() a: AuthContext, @Body() d: CreateHolderDto, @ClientInfo() c: ClientMeta) { return this.r.createHolder(a, d, c); }
  @Patch(':id') @RequirePermissions('rights:write') update(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: UpdateHolderDto, @ClientInfo() c: ClientMeta) { return this.r.updateHolder(a, id, d, c); }
}

@Controller('rights/claims')
@UseInterceptors(IdempotencyInterceptor)
export class ClaimsController {
  constructor(private readonly r: RightsService) {}
  @Get() @RequirePermissions('rights:read') list(@Auth() a: AuthContext, @Query('subjectId') s?: string, @Query('status') st?: string) {
    return this.r.listClaims(a, uuidOpt(s), oneOf(st, ['asserted', 'verified', 'disputed', 'rejected', 'withdrawn']));
  }
  @Post() @RequirePermissions('rights:write') create(@Auth() a: AuthContext, @Body() d: CreateClaimDto, @ClientInfo() c: ClientMeta) { return this.r.createClaim(a, d, c); }
  @Post(':id/verify') @RequirePermissions('rights:review') @HttpCode(HttpStatus.OK) verify(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() c: ClientMeta) { return this.r.verifyClaim(a, id, c); }
  @Post(':id/withdraw') @RequirePermissions('rights:write') @HttpCode(HttpStatus.OK) withdraw(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() c: ClientMeta) { return this.r.setClaimStatus(a, id, 'withdrawn', c); }
  @Post(':id/reject') @RequirePermissions('rights:review') @HttpCode(HttpStatus.OK) reject(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() c: ClientMeta) { return this.r.setClaimStatus(a, id, 'rejected', c); }
}

@Controller('rights/agreements')
@UseInterceptors(IdempotencyInterceptor)
export class AgreementsController {
  constructor(private readonly r: RightsService) {}
  @Get() @RequirePermissions('rights:read') list(@Auth() a: AuthContext, @Query('holderId') h?: string) { return this.r.listAgreements(a, uuidOpt(h)); }
  @Post() @RequirePermissions('rights:write') create(@Auth() a: AuthContext, @Body() d: CreateAgreementDto, @ClientInfo() c: ClientMeta) { return this.r.createAgreement(a, d, c); }
  @Post(':id/terminate') @RequirePermissions('rights:write') @HttpCode(HttpStatus.OK) terminate(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() c: ClientMeta) { return this.r.setAgreementStatus(a, id, 'terminated', c); }
}

@Controller('rights/grants')
@UseInterceptors(IdempotencyInterceptor)
export class GrantsController {
  constructor(private readonly r: RightsService) {}
  @Get() @RequirePermissions('rights:read') list(@Auth() a: AuthContext, @Query('subjectId') s?: string) { return this.r.listGrants(a, uuidOpt(s)); }
  @Post() @RequirePermissions('rights:write') create(@Auth() a: AuthContext, @Body() d: CreateGrantDto, @ClientInfo() c: ClientMeta) { return this.r.createGrant(a, d, c); }
  @Post(':id/revoke') @RequirePermissions('rights:write') @HttpCode(HttpStatus.OK) revoke(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() c: ClientMeta) { return this.r.revokeGrant(a, id, c); }
}

@Controller('rights/consents')
@UseInterceptors(IdempotencyInterceptor)
export class ConsentsController {
  constructor(private readonly r: RightsService) {}
  @Get() @RequirePermissions('rights:read') list(@Auth() a: AuthContext, @Query('holderId') h?: string) { return this.r.listConsents(a, uuidOpt(h)); }
  @Post() @RequirePermissions('consent:manage') create(@Auth() a: AuthContext, @Body() d: CreateConsentDto, @ClientInfo() c: ClientMeta) { return this.r.createConsent(a, d, c); }
  @Post(':id/revoke') @RequirePermissions('consent:manage') @HttpCode(HttpStatus.OK) revoke(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() c: ClientMeta) { return this.r.revokeConsent(a, id, c); }
}

@Controller('rights/disputes')
@UseInterceptors(IdempotencyInterceptor)
export class DisputesController {
  constructor(private readonly r: RightsService) {}
  @Get() @RequirePermissions('rights:read') list(@Auth() a: AuthContext, @Query('status') s?: string) { return this.r.listDisputes(a, oneOf(s, ['open', 'under_review', 'resolved', 'dismissed'])); }
  @Post() @RequirePermissions('rights:write') open(@Auth() a: AuthContext, @Body() d: CreateDisputeDto, @ClientInfo() c: ClientMeta) { return this.r.openDispute(a, d, c); }
  @Post(':id/resolve') @RequirePermissions('rights:review') @HttpCode(HttpStatus.OK) resolve(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: ResolveDisputeDto, @ClientInfo() c: ClientMeta) { return this.r.resolveDispute(a, id, d, c); }
}

/** Evidence, contributions, splits, samples, model licences and provenance (the supporting records). */
@Controller('rights')
@UseInterceptors(IdempotencyInterceptor)
export class RightsRecordsController {
  constructor(private readonly r: RightsService) {}
  @Get('evidence') @RequirePermissions('rights:read') evidence(@Auth() a: AuthContext, @Query('subjectId') s?: string) { return this.r.listEvidence(a, uuidOpt(s)); }
  @Post('evidence') @RequirePermissions('rights:write') addEvidence(@Auth() a: AuthContext, @Body() d: CreateEvidenceDto, @ClientInfo() c: ClientMeta) { return this.r.createEvidence(a, d, c); }
  @Get('evidence-chain') @RequirePermissions('rights:read') chain(@Auth() a: AuthContext) { return this.r.verifyEvidenceChain(a); }
  @Post('contributions') @RequirePermissions('rights:write') contribute(@Auth() a: AuthContext, @Body() d: CreateContributionDto, @ClientInfo() c: ClientMeta) { return this.r.createContribution(a, d, c); }
  @Post('contributions/:id/withdraw') @RequirePermissions('rights:write') @HttpCode(HttpStatus.OK) withdraw(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() c: ClientMeta) { return this.r.withdrawContribution(a, id, c); }
  @Post('splits') @RequirePermissions('rights:write') split(@Auth() a: AuthContext, @Body() d: CreateSplitDto, @ClientInfo() c: ClientMeta) { return this.r.createSplit(a, d, c); }
  @Post('splits/:id/activate') @RequirePermissions('rights:review') @HttpCode(HttpStatus.OK) activate(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() c: ClientMeta) { return this.r.activateSplit(a, id, c); }
  @Get('model-licenses') @RequirePermissions('rights:read') licenses(@Auth() a: AuthContext) { return this.r.listModelLicenses(a); }
  @Post('model-licenses') @RequirePermissions('rights:write') addLicense(@Auth() a: AuthContext, @Body() d: CreateModelLicenseDto, @ClientInfo() c: ClientMeta) { return this.r.createModelLicense(a, d, c); }
  @Post('provenance') @RequirePermissions('rights:write') provenance(@Auth() a: AuthContext, @Body() d: CreateProvenanceDto, @ClientInfo() c: ClientMeta) { return this.r.createProvenance(a, d, c); }
  @Post('samples') @RequirePermissions('rights:write') sample(@Auth() a: AuthContext, @Body() d: DeclareSampleDto, @ClientInfo() c: ClientMeta) { return this.r.declareSample(a, d, c); }
  @Patch('samples/:id') @RequirePermissions('rights:write') updateSample(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: UpdateSampleDto, @ClientInfo() c: ClientMeta) { return this.r.updateSample(a, id, d, c); }
}

/**
 * Clearance: the engine RECOMMENDS; a human decides. Neither approving a review
 * nor an ELIGIBLE outcome authorises a release (that is POST /catalogue/releases/:id/authorize).
 */
@Controller('rights/clearances')
@UseInterceptors(IdempotencyInterceptor)
export class ClearancesController {
  constructor(private readonly clearance: ClearanceService) {}
  /** The human review queue: clearances awaiting a decision, and stale ones needing re-evaluation. */
  @Get() @RequirePermissions('rights:read') queue(@Auth() a: AuthContext, @Query('limit', new DefaultValuePipe(100), ParseIntPipe) l = 100) { return this.clearance.queue(a, lim(l)); }
  @Get(':id') @RequirePermissions('rights:read') get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.clearance.get(a, id); }
  @Post() @RequirePermissions('rights:write') @Throttle({ default: { limit: 30, ttl: 60_000 } }) @HttpCode(HttpStatus.OK)
  evaluate(@Auth() a: AuthContext, @Body() d: EvaluateClearanceDto, @ClientInfo() c: ClientMeta) {
    return this.clearance.evaluate(a, d.subjectId, { ...d.intendedUse, to: d.intendedUse.to ?? null }, c);
  }
  @Post('reevaluate') @RequirePermissions('rights:write') @HttpCode(HttpStatus.OK) reevaluate(@Auth() a: AuthContext, @ClientInfo() c: ClientMeta) { return this.clearance.reevaluateStale(a, c); }
  @Post(':id/review') @RequirePermissions('rights:review') @HttpCode(HttpStatus.OK)
  review(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: ReviewClearanceDto, @ClientInfo() c: ClientMeta) { return this.clearance.review(a, id, d.decision, d.comment ?? null, c); }
}

@Controller('originality/assessments')
export class OriginalityController {
  constructor(private readonly o: OriginalityService) {}
  @Get() @RequirePermissions('originality:read') list(@Auth() a: AuthContext, @Query('subjectId') s?: string, @Query('limit', new DefaultValuePipe(50), ParseIntPipe) l = 50) { return this.o.list(a, uuidOpt(s), lim(l)); }
  @Get(':id') @RequirePermissions('originality:read') get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.o.get(a, id); }
  @Post() @RequirePermissions('originality:run') @Throttle({ default: { limit: 20, ttl: 60_000 } })
  run(@Auth() a: AuthContext, @Body() d: RunAssessmentDto, @Headers('idempotency-key') key: string | undefined, @ClientInfo() c: ClientMeta) {
    if (key !== undefined && !/^[A-Za-z0-9_.:-]{8,200}$/.test(key)) throw Errors.badRequest('Idempotency-Key must be 8-200 characters of [A-Za-z0-9_.:-]');
    return this.o.run(a, d.subjectId, key ?? null, c);
  }
}
