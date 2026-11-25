import { Controller, DefaultValuePipe, Get, HttpCode, HttpStatus, Param, ParseBoolPipe, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Auth, AuthContext } from '../../common/request-context';
import { Errors } from '../../common/errors';
import { DatabaseService } from '../../database/database.service';
import { RequirePermissions } from '../rbac/permissions';

/** In-app notifications produced from the outbox. Visible to people who manage releases. */
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly db: DatabaseService) {}

  @Get() @RequirePermissions('releases:manage')
  list(@Auth() a: AuthContext, @Query('unread', new DefaultValuePipe(false), ParseBoolPipe) unread: boolean) {
    return this.db.withContext({ userId: a.userId, tenantId: a.tenantId }, (tx) => tx.many(
      `SELECT id, kind, severity, title, body, link, created_at AS "createdAt", read_at AS "readAt"
         FROM notifications WHERE ($1::boolean = false OR read_at IS NULL) ORDER BY created_at DESC LIMIT 200`, [unread]));
  }

  @Post(':id/read') @RequirePermissions('releases:manage') @HttpCode(HttpStatus.OK)
  async read(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) {
    const n = await this.db.withContext({ userId: a.userId, tenantId: a.tenantId }, (tx) =>
      tx.exec('UPDATE notifications SET read_at = COALESCE(read_at, now()), read_by = COALESCE(read_by, $2) WHERE id = $1', [id, a.userId]));
    if (n === 0) throw Errors.notFound('Notification');
    return { id, read: true };
  }
}
