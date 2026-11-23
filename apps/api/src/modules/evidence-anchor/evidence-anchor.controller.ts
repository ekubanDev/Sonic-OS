import { Controller, DefaultValuePipe, Get, ParseIntPipe, Query } from '@nestjs/common';
import { Auth, AuthContext } from '../../common/request-context';
import { RequirePermissions } from '../rbac/permissions';
import { EvidenceAnchorService } from './evidence-anchor.service';

@Controller('evidence-anchors')
export class EvidenceAnchorController {
  constructor(private readonly anchors: EvidenceAnchorService) {}

  @Get() @RequirePermissions('agent_logs:read')
  list(@Auth() a: AuthContext, @Query('limit', new DefaultValuePipe(100), ParseIntPipe) limit = 100) { return this.anchors.list(a, Math.min(Math.max(limit, 1), 500)); }

  /** Compares live evidence chains with the external write-once anchors. */
  @Get('verify') @RequirePermissions('agent_logs:read')
  verify(@Auth() a: AuthContext) { return this.anchors.verify(a); }
}
