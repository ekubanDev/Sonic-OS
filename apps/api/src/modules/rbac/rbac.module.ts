import { Module } from '@nestjs/common';
import { InvitationsService } from './invitations.service';
import { MembersService } from './members.service';
import { InvitationsController, MembersController, RolesController } from './rbac.controllers';
import { RolesService } from './roles.service';

@Module({
  providers: [MembersService, RolesService, InvitationsService],
  controllers: [MembersController, RolesController, InvitationsController],
  exports: [InvitationsService],
})
export class RbacModule {}
