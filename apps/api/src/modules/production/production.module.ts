import { Module } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service';
import { AgentsCoreModule } from '../agents/agents-core.module';
import { AgentsModule } from '../agents/agents.module';
import { OriginalityModule } from '../originality/originality.module';
import { RightsModule } from '../rights/rights.module';
import { ProductionActivities } from './orchestration/production-activities';
import { ProductionCostsController } from './production-costs.controller';
import { ProductionCostsService } from './production-costs.service';
import { ProductionJobsController } from './production-jobs.controller';
import { ProductionJobsService } from './production-jobs.service';
import { ProductionReportService } from './production-report.service';
import { AudioProductionService, FFMPEG_RUNNER } from './audio/audio-production.service';
import { FfmpegRunner } from './audio/ffmpeg-runner';
import { FakeMusicProvider } from './providers/fake-music-provider';
import { MUSIC_PROVIDERS } from './providers/music-provider';
import { ProviderRegistry } from './providers/provider-registry';

/**
 * Providers are registered ONLY for keys that have an adapter. `simulated` is the deterministic test double.
 * No real provider adapter exists yet (ADR-0015): configuring an unknown key stops the application at startup
 * instead of quietly falling back to the simulation.
 */
export function providerRegistryFactory(config: AppConfigService): ProviderRegistry {
  const keys = config.get('MUSIC_PROVIDERS').split(',').map((k) => k.trim()).filter(Boolean);
  const providers = keys.map((k) => {
    // Every "simulated*" key is the labelled simulation (a second one exists so failover can be exercised). None is a real provider.
    if (k === 'simulated' || k.startsWith('simulated-')) return new FakeMusicProvider({ key: k });
    throw new Error(`MUSIC_PROVIDERS names "${k}", but no adapter for it exists`);
  });
  return new ProviderRegistry(providers);
}

@Module({
  imports: [AgentsCoreModule, AgentsModule, RightsModule, OriginalityModule],
  controllers: [ProductionJobsController, ProductionCostsController],
  providers: [
    {
      provide: FFMPEG_RUNNER, inject: [AppConfigService],
      useFactory: (c: AppConfigService) => new FfmpegRunner({ ffmpegPath: c.get('FFMPEG_PATH'), ffprobePath: c.get('FFPROBE_PATH'), timeoutMs: c.get('AUDIO_PROCESS_TIMEOUT_SECONDS') * 1000 }),
    },
    { provide: MUSIC_PROVIDERS, inject: [AppConfigService], useFactory: providerRegistryFactory },
    AudioProductionService,
    ProductionJobsService,
    ProductionReportService,
    ProductionCostsService,
    ProductionActivities,
  ],
  exports: [AudioProductionService, ProductionActivities, ProductionJobsService, ProductionReportService, MUSIC_PROVIDERS, FFMPEG_RUNNER],
})
export class ProductionModule {}
