import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Auth, AuthContext, ClientInfo, ClientMeta, Public } from '../../common/request-context';
import { TokenDto } from '../auth/auth.dto';
import { InvitationsService, InvitationView } from './invitations.service';
import { MembersService, MemberView } from './members.service';
import { RequirePermissions } from './permissions';
import { CreateInvitationDto, CreateRoleDto, UpdateMemberDto, UpdateRoleDto } from './rbac.dto';
import { RolesService, RoleView } from './roles.service';

/** All endpoints operate on the caller's *active* tenant; there is no tenant id in the URL to tamper with. */
@Controller('members')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  @Get()
  @RequirePermissions('members:read')
  list(@Auth() auth: AuthContext): Promise<MemberView[]> {
    return this.members.list(auth);
  }

  @Patch(':membershipId')
  @RequirePermissions('members:manage')
  update(
    @Auth() auth: AuthContext,
    @Param('membershipId', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMemberDto,
    @ClientInfo() client: ClientMeta,
  ): Promise<MemberView> {
    return this.members.update(auth, id, dto, client);
  }

  @Delete(':membershipId')
  @RequirePermissions('members:manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Auth() auth: AuthContext, @Param('membershipId', ParseUUIDPipe) id: string, @ClientInfo() client: ClientMeta): Promise<void> {
    return this.members.remove(auth, id, client);
  }
}

@Controller('roles')
export class RolesController {
  constructor(private readonly roles: RolesService) {}

  @Get()
  @RequirePermissions('roles:read')
  list(@Auth() auth: AuthContext): Promise<RoleView[]> {
    return this.roles.list(auth);
  }

  @Get('permissions')
  @RequirePermissions('roles:read')
  permissions(@Auth() auth: AuthContext) {
    return this.roles.listPermissions(auth);
  }

  @Post()
  @RequirePermissions('roles:manage')
  create(@Auth() auth: AuthContext, @Body() dto: CreateRoleDto, @ClientInfo() client: ClientMeta): Promise<RoleView> {
    return this.roles.create(auth, dto, client);
  }

  @Patch(':roleId')
  @RequirePermissions('roles:manage')
  update(
    @Auth() auth: AuthContext,
    @Param('roleId', ParseUUIDPipe) id: string,
    @Body() dto: UpdateRoleDto,
    @ClientInfo() client: ClientMeta,
  ): Promise<RoleView> {
    return this.roles.update(auth, id, dto, client);
  }

  @Delete(':roleId')
  @RequirePermissions('roles:manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(@Auth() auth: AuthContext, @Param('roleId', ParseUUIDPipe) id: string, @ClientInfo() client: ClientMeta): Promise<void> {
    return this.roles.remove(auth, id, client);
  }
}

@Controller('invitations')
export class InvitationsController {
  constructor(private readonly invitations: InvitationsService) {}

  @Get()
  @RequirePermissions('members:invite')
  list(@Auth() auth: AuthContext): Promise<InvitationView[]> {
    return this.invitations.list(auth);
  }

  @Post()
  @RequirePermissions('members:invite')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  create(@Auth() auth: AuthContext, @Body() dto: CreateInvitationDto, @ClientInfo() client: ClientMeta): Promise<InvitationView> {
    return this.invitations.create(auth, dto.email, dto.roleId, client);
  }

  @Delete(':invitationId')
  @RequirePermissions('members:invite')
  @HttpCode(HttpStatus.NO_CONTENT)
  revoke(@Auth() auth: AuthContext, @Param('invitationId', ParseUUIDPipe) id: string, @ClientInfo() client: ClientMeta): Promise<void> {
    return this.invitations.revoke(auth, id, client);
  }

  /** Token is sent in the body (not the URL) so it does not land in access logs. */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('preview')
  @HttpCode(HttpStatus.OK)
  preview(@Body() dto: TokenDto) {
    return this.invitations.preview(dto.token);
  }

  /** Authenticated, but needs no tenant permission: the invitation itself is the grant. */
  @Post('accept')
  @HttpCode(HttpStatus.OK)
  accept(@Auth() auth: AuthContext, @Body() dto: TokenDto, @ClientInfo() client: ClientMeta) {
    return this.invitations.accept(auth, dto.token, client);
  }
}
