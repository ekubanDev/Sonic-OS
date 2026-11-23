import {
  Body, Controller, Delete, Get, HttpCode, HttpStatus, Injectable, Module, Param, ParseUUIDPipe, Patch, Post,
} from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsUUID, Length, Matches, MaxLength } from 'class-validator';
import { Errors } from '../../common/errors';
import { Auth, AuthContext, ClientInfo, ClientMeta } from '../../common/request-context';
import { DatabaseService, Tx } from '../../database/database.service';
import { AuditService } from '../audit/audit.service';
import { RequirePermissions } from '../rbac/permissions';
import { PROJECT_STATUSES, ProjectPolicy, ProjectStatus } from './project.policy';

// ------------------------------------------------------------------ DTOs ---
const Trim = (): PropertyDecorator => Transform(({ value }) => (typeof value === 'string' ? value.trim() : value));

const PROJECT_TYPES = ['general', 'single', 'ep', 'album', 'video', 'campaign'] as const;

export class CreateProjectDto {
  @Trim()
  @IsString()
  @Length(1, 200)
  title!: string;

  // Module 03: creative-project fields (backward compatible: all optional).
  @IsOptional() @IsUUID() artistId?: string;
  @IsOptional() @IsIn(PROJECT_TYPES) projectType?: (typeof PROJECT_TYPES)[number];
  @IsOptional() @IsString() @MaxLength(10000) brief?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) targetDate?: string;
}

export class UpdateProjectDto {
  @IsOptional()
  @Trim()
  @IsString()
  @Length(1, 200)
  title?: string;

  @IsOptional()
  @IsIn(PROJECT_STATUSES)
  status?: ProjectStatus;

  @IsOptional() @IsUUID() artistId?: string;
  @IsOptional() @IsIn(PROJECT_TYPES) projectType?: (typeof PROJECT_TYPES)[number];
  @IsOptional() @IsString() @MaxLength(10000) brief?: string;
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) targetDate?: string;
}

export interface ProjectView {
  id: string;
  title: string;
  status: ProjectStatus;
  createdBy: string | null;
  artistId: string | null;
  projectType: string;
  brief: string;
  targetDate: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface ProjectRow { id: string; title: string; status: ProjectStatus; created_by: string | null; artist_id: string | null; project_type: string; brief: string; target_date: string | null; created_at: Date; updated_at: Date }
const toView = (r: ProjectRow): ProjectView => ({
  id: r.id, title: r.title, status: r.status, createdBy: r.created_by, artistId: r.artist_id, projectType: r.project_type, brief: r.brief,
  targetDate: r.target_date, createdAt: r.created_at, updatedAt: r.updated_at,
});
const COLS = "id, title, status, created_by, artist_id, project_type, brief, to_char(target_date, 'YYYY-MM-DD') AS target_date, created_at, updated_at";

// --------------------------------------------------------------- service ---
/**
 * Minimal project CRUD — the reference implementation of layered authz:
 *   1. route guard:  role holds project:* permission       (RBAC)
 *   2. RLS:          project belongs to the active tenant    (isolation)
 *   3. ProjectPolicy: ownership / approval rules            (resource-level)
 * Note no query filters by tenant_id explicitly: RLS does it.
 */
@Injectable()
export class ProjectsService {
  constructor(private readonly db: DatabaseService, private readonly audit: AuditService) {}

  private ctx(auth: AuthContext) {
    return { userId: auth.userId, tenantId: auth.tenantId };
  }

  list(auth: AuthContext): Promise<ProjectView[]> {
    return this.db.withContext(this.ctx(auth), async (tx) =>
      (await tx.many<ProjectRow>(`SELECT ${COLS} FROM projects ORDER BY created_at DESC LIMIT 200`)).map(toView));
  }

  get(auth: AuthContext, id: string): Promise<ProjectView> {
    return this.db.withContext(this.ctx(auth), async (tx) => toView(await this.load(tx, id)));
  }

  create(auth: AuthContext, dto: CreateProjectDto, client: ClientMeta): Promise<ProjectView> {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      const row = await tx.one<ProjectRow>(
        `INSERT INTO projects (tenant_id, title, created_by, artist_id, project_type, brief, target_date) VALUES ($1, $2, $3, $4, COALESCE($5, 'general'), COALESCE($6, ''), $7) RETURNING ${COLS}`,
        [auth.tenantId, dto.title, auth.userId, dto.artistId ?? null, dto.projectType ?? null, dto.brief ?? null, dto.targetDate ?? null],
      );
      await this.audit.record(tx, { action: 'project.created', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'project', targetId: row.id, client });
      return toView(row);
    });
  }

  update(auth: AuthContext, id: string, dto: UpdateProjectDto, client: ClientMeta): Promise<ProjectView> {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      const current = await this.load(tx, id, true);
      const ref = { createdBy: current.created_by, status: current.status };
      if (!ProjectPolicy.canEdit(auth, ref)) throw Errors.forbidden('You can only edit projects you created');
      if (dto.status && !ProjectPolicy.canTransition(auth, current.status, dto.status)) {
        throw Errors.forbidden('Approving projects requires the publish:approve permission');
      }
      const row = await tx.one<ProjectRow>(
        `UPDATE projects SET title = COALESCE($2, title), status = COALESCE($3, status), artist_id = COALESCE($4, artist_id), project_type = COALESCE($5, project_type),
                brief = COALESCE($6, brief), target_date = COALESCE($7, target_date) WHERE id = $1 RETURNING ${COLS}`,
        [id, dto.title ?? null, dto.status ?? null, dto.artistId ?? null, dto.projectType ?? null, dto.brief ?? null, dto.targetDate ?? null],
      );
      await this.audit.record(tx, {
        action: dto.status === 'approved' ? 'project.approved' : 'project.updated', tenantId: auth.tenantId, actorUserId: auth.userId,
        targetType: 'project', targetId: id, metadata: { from: current.status, to: row.status }, client,
      });
      return toView(row);
    });
  }

  remove(auth: AuthContext, id: string, client: ClientMeta): Promise<void> {
    return this.db.withContext(this.ctx(auth), async (tx) => {
      const current = await this.load(tx, id, true);
      if (!ProjectPolicy.canDelete(auth, { createdBy: current.created_by, status: current.status })) {
        throw Errors.forbidden('You can only delete projects you created');
      }
      await tx.exec('DELETE FROM projects WHERE id = $1', [id]);
      await this.audit.record(tx, { action: 'project.deleted', tenantId: auth.tenantId, actorUserId: auth.userId, targetType: 'project', targetId: id, client });
    });
  }

  /** Cross-tenant ids are invisible under RLS, so they yield 404 — never 403 — and do not reveal existence. */
  private async load(tx: Tx, id: string, lock = false): Promise<ProjectRow> {
    const row = await tx.maybeOne<ProjectRow>(`SELECT ${COLS} FROM projects WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id]);
    if (!row) throw Errors.notFound('Project');
    return row;
  }
}

// ------------------------------------------------------------ controller ---
@Controller('projects')
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Get()
  @RequirePermissions('project:read')
  list(@Auth() auth: AuthContext) {
    return this.projects.list(auth);
  }

  @Get(':id')
  @RequirePermissions('project:read')
  get(@Auth() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.projects.get(auth, id);
  }

  @Post()
  @RequirePermissions('project:create')
  create(@Auth() auth: AuthContext, @Body() dto: CreateProjectDto, @ClientInfo() client: ClientMeta) {
    return this.projects.create(auth, dto, client);
  }

  /** Guard only requires read access; ProjectPolicy decides edit rights per project. */
  @Patch(':id')
  @RequirePermissions('project:read')
  update(@Auth() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateProjectDto, @ClientInfo() client: ClientMeta) {
    return this.projects.update(auth, id, dto, client);
  }

  @Delete(':id')
  @RequirePermissions('project:read')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Auth() auth: AuthContext, @Param('id', ParseUUIDPipe) id: string, @ClientInfo() client: ClientMeta) {
    return this.projects.remove(auth, id, client);
  }
}

@Module({ providers: [ProjectsService], controllers: [ProjectsController] })
export class ProjectsModule {}
