import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { AppConfigService } from './config/app-config.service';
import { AppConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { HealthController } from './health.controller';
import { EvidenceAnchorModule } from './modules/evidence-anchor/evidence-anchor.module';
import { OutboxModule } from './modules/outbox/outbox.module';
import { ProductionModule } from './modules/production/production.module';
import { AgentsModule } from './modules/agents/agents.module';
import { AuditModule } from './modules/audit/audit.module';
import { AuthModule } from './modules/auth/auth.module';
import { JwtAuthGuard } from './modules/auth/jwt-auth.guard';
import { MailModule } from './modules/mail/mail.module';
import { ProjectsModule } from './modules/projects/projects';
import { PermissionsGuard } from './modules/rbac/permissions.guard';
import { RightsModule } from './modules/rights/rights.module';
import { CatalogueModule } from './modules/catalogue/catalogue.module';
import { ClearanceModule } from './modules/clearance/clearance.module';
import { OriginalityModule } from './modules/originality/originality.module';
import { StorageModule } from './modules/storage/storage.module';
import { RbacModule } from './modules/rbac/rbac.module';
import { TenancyModule } from './modules/tenancy/tenancy.module';

const REQUEST_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

@Module({
  imports: [
    AppConfigModule,
    LoggerModule.forRootAsync({
      inject: [AppConfigService],
      useFactory: (config: AppConfigService) => ({
        pinoHttp: {
          level: config.get('LOG_LEVEL'),
          // Accept a well-formed upstream request id for tracing, else mint one.
          genReqId: (req: IncomingMessage) => {
            const incoming = req.headers['x-request-id'];
            return typeof incoming === 'string' && REQUEST_ID_RE.test(incoming) ? incoming : randomUUID();
          },
          // Credentials must never reach log storage.
          redact: {
            paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', 'req.body', '*.password', '*.token'],
            censor: '[REDACTED]',
          },
          autoLogging: { ignore: (req: IncomingMessage) => req.url === '/api/v1/health' },
          transport: config.get('NODE_ENV') === 'development' ? { target: 'pino-pretty', options: { singleLine: true } } : undefined,
        },
      }),
    }),
    ThrottlerModule.forRootAsync({
      inject: [AppConfigService],
      useFactory: (config: AppConfigService) => ({
        // Global default; auth endpoints override with stricter limits.
        throttlers: [{ name: 'default', ttl: 60_000, limit: 120 }],
        skipIf: () => !config.get('THROTTLE_ENABLED'),
      }),
    }),
    DatabaseModule,
    AuditModule,
    MailModule,
    AuthModule,
    TenancyModule,
    RbacModule,
    ProjectsModule,
    AgentsModule,
    StorageModule,
    OriginalityModule,
    ClearanceModule,
    CatalogueModule,
    RightsModule,
    EvidenceAnchorModule,
    OutboxModule,
    ProductionModule,
  ],
  controllers: [HealthController],
  providers: [
    // Order matters: rate-limit → authenticate → authorise.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: PermissionsGuard },
  ],
})
export class AppModule {}
