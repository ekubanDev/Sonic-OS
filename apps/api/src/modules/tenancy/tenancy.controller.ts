import { Body, Controller, Get, Patch, Post } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsString, Length } from 'class-validator';
import { Throttle } from '@nestjs/throttler';
import { Auth, AuthContext, ClientInfo, ClientMeta } from '../../common/request-context';
import { RequirePermissions } from '../rbac/permissions';
import { MembershipView, TenancyService, TenantView } from './tenancy.service';

export class TenantNameDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Length(1, 120)
  name!: string;
}

@Controller('tenants')
export class TenancyController {
  constructor(private readonly tenancy: TenancyService) {}

  /** Workspaces the caller belongs to (for the tenant switcher). */
  @Get()
  mine(@Auth() auth: AuthContext): Promise<MembershipView[]> {
    return this.tenancy.listForUser(auth.userId);
  }

  /** Any signed-in user may create a workspace and becomes its owner. Switch to it via /auth/switch-tenant. */
  @Post()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  create(@Auth() auth: AuthContext, @Body() dto: TenantNameDto, @ClientInfo() client: ClientMeta): Promise<TenantView> {
    return this.tenancy.create(auth.userId, dto.name, client);
  }

  @Get('current')
  @RequirePermissions('tenant:read')
  current(@Auth() auth: AuthContext): Promise<TenantView> {
    return this.tenancy.getCurrent(auth);
  }

  @Patch('current')
  @RequirePermissions('tenant:update')
  update(@Auth() auth: AuthContext, @Body() dto: TenantNameDto, @ClientInfo() client: ClientMeta): Promise<TenantView> {
    return this.tenancy.updateCurrent(auth, dto.name, client);
  }
}
