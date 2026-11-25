import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseInterceptors, Headers, DefaultValuePipe, ParseIntPipe } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { IdempotencyInterceptor } from '../../common/idempotency.interceptor';
import { Errors } from '../../common/errors';
import { Auth, AuthContext, ClientInfo, ClientMeta } from '../../common/request-context';
import { ClearanceService } from '../clearance/clearance.service';
import { RequirePermissions } from '../rbac/permissions';
import { MediaService } from '../storage/media.service';
import { CatalogueService } from './catalogue.service';
import {
  AddPersonaReferenceDto, AddTrackDto, ResolveRemediationDto, AuthorizeUploadDto, CreateArtistDto, CreateAssetDto, CreateCompositionVersionDto, CreatePersonaDto, CreateRecordingDto,
  CreateRecordingVersionDto, CreateReleaseDto, CreateVideoDto, CreateWorkDto, UpdateArtistDto, UpdatePersonaDto, UpdateRecordingDto, UpdateReleaseDto,
  UpdateVideoDto, UpdateWorkDto,
} from './catalogue.dto';

const STATUS_RE = /^(draft|active|archived|in_review|authorized)$/;
const okStatus = (s?: string) => { if (s && !STATUS_RE.test(s)) throw Errors.badRequest('Unknown status'); return s; };
/** Archiving is a separate, stronger permission than editing. */
const guardArchive = (auth: AuthContext, status?: string) => {
  if (status === 'archived' && !auth.permissions.has('catalogue:archive')) throw Errors.forbidden('Archiving requires the catalogue:archive permission');
};

@Controller('artists')
@UseInterceptors(IdempotencyInterceptor)
export class ArtistsController {
  constructor(private readonly c: CatalogueService) {}
  @Get() @RequirePermissions('catalogue:read') list(@Auth() a: AuthContext, @Query('status') s?: string) { return this.c.listArtists(a, okStatus(s)); }
  @Get(':id') @RequirePermissions('catalogue:read') get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.c.getArtist(a, id); }
  @Post() @RequirePermissions('catalogue:write') create(@Auth() a: AuthContext, @Body() d: CreateArtistDto, @ClientInfo() cl: ClientMeta) { return this.c.createArtist(a, d, cl); }
  @Patch(':id') @RequirePermissions('catalogue:write')
  update(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: UpdateArtistDto, @ClientInfo() cl: ClientMeta) { guardArchive(a, d.status); return this.c.updateArtist(a, id, d, cl); }
  @Post(':id/personas') @RequirePermissions('catalogue:write')
  persona(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: CreatePersonaDto, @ClientInfo() cl: ClientMeta) { return this.c.createPersona(a, id, d, cl); }
  @Patch(':id/personas/:personaId') @RequirePermissions('catalogue:write')
  personaStatus(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('personaId', ParseUUIDPipe) pid: string, @Body() d: UpdatePersonaDto, @ClientInfo() cl: ClientMeta) { return this.c.setPersonaStatus(a, id, pid, d.status, cl); }
  @Post(':id/personas/:personaId/references') @RequirePermissions('catalogue:write')
  reference(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('personaId', ParseUUIDPipe) pid: string, @Body() d: AddPersonaReferenceDto, @ClientInfo() cl: ClientMeta) { return this.c.addPersonaReference(a, id, pid, d, cl); }
}

@Controller('catalogue/works')
@UseInterceptors(IdempotencyInterceptor)
export class WorksController {
  constructor(private readonly c: CatalogueService) {}
  @Get() @RequirePermissions('catalogue:read') list(@Auth() a: AuthContext, @Query('status') s?: string) { return this.c.listWorks(a, okStatus(s)); }
  @Get(':id') @RequirePermissions('catalogue:read') get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.c.getWork(a, id); }
  @Post() @RequirePermissions('catalogue:write') create(@Auth() a: AuthContext, @Body() d: CreateWorkDto, @ClientInfo() cl: ClientMeta) { return this.c.createWork(a, d, cl); }
  @Patch(':id') @RequirePermissions('catalogue:write')
  update(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: UpdateWorkDto, @ClientInfo() cl: ClientMeta) { guardArchive(a, d.status); return this.c.updateWork(a, id, d, cl); }
  @Post(':id/versions') @RequirePermissions('catalogue:write')
  version(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: CreateCompositionVersionDto, @ClientInfo() cl: ClientMeta) { return this.c.addCompositionVersion(a, id, d, cl); }
}

@Controller('catalogue/recordings')
@UseInterceptors(IdempotencyInterceptor)
export class RecordingsController {
  constructor(private readonly c: CatalogueService) {}
  @Get() @RequirePermissions('catalogue:read') list(@Auth() a: AuthContext, @Query('status') s?: string) { return this.c.listRecordings(a, okStatus(s)); }
  @Get(':id') @RequirePermissions('catalogue:read') get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.c.getRecording(a, id); }
  @Post() @RequirePermissions('catalogue:write') create(@Auth() a: AuthContext, @Body() d: CreateRecordingDto, @ClientInfo() cl: ClientMeta) { return this.c.createRecording(a, d, cl); }
  @Patch(':id') @RequirePermissions('catalogue:write')
  update(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: UpdateRecordingDto, @ClientInfo() cl: ClientMeta) { guardArchive(a, d.status); return this.c.updateRecording(a, id, d, cl); }
  @Post(':id/versions') @RequirePermissions('catalogue:write')
  version(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: CreateRecordingVersionDto, @ClientInfo() cl: ClientMeta) { return this.c.addRecordingVersion(a, id, d, cl); }
}

@Controller('catalogue/videos')
@UseInterceptors(IdempotencyInterceptor)
export class VideosController {
  constructor(private readonly c: CatalogueService) {}
  @Get() @RequirePermissions('catalogue:read') list(@Auth() a: AuthContext, @Query('status') s?: string) { return this.c.listVideos(a, okStatus(s)); }
  @Get(':id') @RequirePermissions('catalogue:read') get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.c.getVideo(a, id); }
  @Post() @RequirePermissions('catalogue:write') create(@Auth() a: AuthContext, @Body() d: CreateVideoDto, @ClientInfo() cl: ClientMeta) { return this.c.createVideo(a, d, cl); }
  @Patch(':id') @RequirePermissions('catalogue:write')
  update(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: UpdateVideoDto, @ClientInfo() cl: ClientMeta) { guardArchive(a, d.status); return this.c.updateVideo(a, id, d, cl); }
}

/** Assets: files are metadata here; bytes move only through presigned, server-verified uploads. */
@Controller('catalogue/assets')
export class AssetsController {
  constructor(private readonly media: MediaService) {}
  @Get() @RequirePermissions('catalogue:read')
  list(@Auth() a: AuthContext, @Query('recordingId') recordingId?: string, @Query('workId') workId?: string, @Query('kind') kind?: string, @Query('limit', new DefaultValuePipe(100), ParseIntPipe) limit = 100) {
    for (const id of [recordingId, workId]) if (id && !/^[0-9a-f-]{36}$/i.test(id)) throw Errors.badRequest('Invalid id filter');
    return this.media.listAssets(a, { recordingId, workId, kind, limit: Math.min(Math.max(limit, 1), 200) });
  }
  @Get(':id') @RequirePermissions('catalogue:read') get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.media.getAsset(a, id); }
  @Post() @RequirePermissions('media:upload') @UseInterceptors(IdempotencyInterceptor)
  create(@Auth() a: AuthContext, @Body() d: CreateAssetDto, @ClientInfo() cl: ClientMeta) { return this.media.createAsset(a, d, cl); }

  /** Step 1: returns a presigned PUT scoped to one key/type/length/SHA-256. Idempotent via the Idempotency-Key header. */
  @Post(':id/uploads') @RequirePermissions('media:upload') @Throttle({ default: { limit: 60, ttl: 60_000 } })
  upload(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: AuthorizeUploadDto, @Headers('idempotency-key') key: string | undefined, @ClientInfo() cl: ClientMeta) {
    if (key !== undefined && !/^[A-Za-z0-9_.:-]{8,200}$/.test(key)) throw Errors.badRequest('Idempotency-Key must be 8-200 characters of [A-Za-z0-9_.:-]');
    return this.media.authorizeUpload(a, id, d, key ?? null, cl);
  }
  /** Step 2: the SERVER verifies the stored object; the client's say-so is never trusted. */
  @Post('uploads/:uploadId/complete') @RequirePermissions('media:upload') @HttpCode(HttpStatus.OK)
  complete(@Auth() a: AuthContext, @Param('uploadId', ParseUUIDPipe) uploadId: string, @ClientInfo() cl: ClientMeta) { return this.media.completeUpload(a, uploadId, cl); }

  @Get(':id/download-url') @RequirePermissions('media:download') @Throttle({ default: { limit: 60, ttl: 60_000 } })
  download(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Query('version') v: string | undefined, @ClientInfo() cl: ClientMeta) {
    if (v !== undefined && !/^\d{1,6}$/.test(v)) throw Errors.badRequest('version must be a positive integer');
    return this.media.downloadUrl(a, id, v ? Number(v) : 'latest', cl);
  }
}

@Controller('catalogue/releases')
@UseInterceptors(IdempotencyInterceptor)
export class ReleasesController {
  constructor(private readonly c: CatalogueService, private readonly clearance: ClearanceService) {}
  @Get() @RequirePermissions('catalogue:read') list(@Auth() a: AuthContext, @Query('status') s?: string) { return this.c.listReleases(a, okStatus(s)); }
  @Get(':id') @RequirePermissions('catalogue:read') get(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.c.getRelease(a, id); }
  @Post() @RequirePermissions('releases:manage') create(@Auth() a: AuthContext, @Body() d: CreateReleaseDto, @ClientInfo() cl: ClientMeta) { return this.c.createRelease(a, d, cl); }
  @Patch(':id') @RequirePermissions('releases:manage')
  update(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: UpdateReleaseDto, @ClientInfo() cl: ClientMeta) { return this.c.updateRelease(a, id, d, cl); }
  @Post(':id/tracks') @RequirePermissions('releases:manage')
  addTrack(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: AddTrackDto, @ClientInfo() cl: ClientMeta) { return this.c.addTrack(a, id, d, cl); }
  @Delete(':id/tracks/:trackId') @RequirePermissions('releases:manage') @HttpCode(HttpStatus.NO_CONTENT)
  removeTrack(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Param('trackId', ParseUUIDPipe) t: string, @ClientInfo() cl: ClientMeta) { return this.c.removeTrack(a, id, t, cl); }
  /** History of every authorization (active and invalidated), each with the clearances it relied on. */
  @Get(':id/authorizations') @RequirePermissions('catalogue:read') authorizations(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.clearance.authorizationHistory(a, id); }
  /** Dry run: may this release be used for distribution or licensing right now? Informational; the database enforces it. */
  @Get(':id/commercial-gate') @RequirePermissions('catalogue:read') gate(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.clearance.commercialGate(a, id); }
  @Get(':id/remediations') @RequirePermissions('catalogue:read') remediations(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.clearance.listRemediations(a, id); }
  @Post(':id/submit') @RequirePermissions('releases:manage') @HttpCode(HttpStatus.OK)
  submit(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() cl: ClientMeta) { return this.clearance.submitReleaseForReview(a, id, cl).then(() => ({ status: 'in_review' })); }
  /** A separate, human-controlled decision. The database re-checks the permission and every clearance. Nothing is distributed. */
  @Post(':id/authorize') @RequirePermissions('releases:authorize') @HttpCode(HttpStatus.OK)
  authorize(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() cl: ClientMeta) { return this.clearance.authorizeRelease(a, id, cl); }
}

/** Remediation of a release that lost its legal basis after commercial use. A human decision. */
@Controller('catalogue/remediations')
export class RemediationsController {
  constructor(private readonly clearance: ClearanceService) {}
  @Post(':id/resolve') @RequirePermissions('releases:authorize') @HttpCode(HttpStatus.OK)
  resolve(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() d: ResolveRemediationDto, @ClientInfo() cl: ClientMeta) { return this.clearance.resolveRemediation(a, id, d.note, cl); }
}
