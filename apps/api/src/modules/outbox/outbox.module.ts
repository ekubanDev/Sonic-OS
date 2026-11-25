import { Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller';
import { OutboxService } from './outbox.service';

@Module({ providers: [OutboxService], controllers: [NotificationsController], exports: [OutboxService] })
export class OutboxModule {}
