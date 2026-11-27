import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/config.module';
import { DatabaseModule } from './database/database.module';
import { AuditModule } from './modules/audit/audit.module';
import { AgentsCoreModule } from './modules/agents/agents-core.module';
import { EvidenceAnchorModule } from './modules/evidence-anchor/evidence-anchor.module';
import { OutboxModule } from './modules/outbox/outbox.module';
import { ProductionModule } from './modules/production/production.module';
import { StorageModule } from './modules/storage/storage.module';

/**
 * Worker process composition: configuration, RLS-scoped database access,
 * audit and agent domain services. No HTTP server, controllers or auth
 * guards — the worker is not reachable from the network.
 */
@Module({ imports: [AppConfigModule, DatabaseModule, AuditModule, AgentsCoreModule, StorageModule, EvidenceAnchorModule, OutboxModule, ProductionModule] })
export class WorkerModule {}
