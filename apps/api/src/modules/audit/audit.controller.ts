import { Controller, DefaultValuePipe, Get, ParseIntPipe, Query } from '@nestjs/common';
import { Auth, AuthContext } from '../../common/request-context';
import { DatabaseService } from '../../database/database.service';
import { RequirePermissions } from '../rbac/permissions';

@Controller('audit-events')
export class AuditController {
  constructor(private readonly db: DatabaseService) {}

  /** Keyset-paginated, newest first. `before` is the last id from the previous page. */
  @Get()
  @RequirePermissions('audit:read')
  list(
    @Auth() auth: AuthContext,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number,
    @Query('before', new DefaultValuePipe(0), ParseIntPipe) before: number,
  ) {
    const size = Math.min(Math.max(limit, 1), 200);
    return this.db.withContext({ userId: auth.userId, tenantId: auth.tenantId }, (tx) =>
      tx.many(
        `SELECT e.id::text, e.action, e.target_type AS "targetType", e.target_id AS "targetId", e.metadata,
                e.created_at AS "createdAt", u.display_name AS "actorName"
           FROM audit_events e LEFT JOIN users u ON u.id = e.actor_user_id
          WHERE e.tenant_id = $1 AND ($2 = 0 OR e.id < $2)
          ORDER BY e.id DESC LIMIT $3`,
        [auth.tenantId, before, size],
      ),
    );
  }
}
