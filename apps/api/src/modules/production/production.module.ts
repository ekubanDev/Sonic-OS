import { Module } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service';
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
    if (k === 'simulated') return new FakeMusicProvider({ key: 'simulated' });
    throw new Error(`MUSIC_PROVIDERS names "${k}", but no adapter for it exists`);
  });
  return new ProviderRegistry(providers);
}

@Module({
  providers: [
    {
      provide: FFMPEG_RUNNER, inject: [AppConfigService],
      useFactory: (c: AppConfigService) => new FfmpegRunner({ ffmpegPath: c.get('FFMPEG_PATH'), ffprobePath: c.get('FFPROBE_PATH'), timeoutMs: c.get('AUDIO_PROCESS_TIMEOUT_SECONDS') * 1000 }),
    },
    { provide: MUSIC_PROVIDERS, inject: [AppConfigService], useFactory: providerRegistryFactory },
    AudioProductionService,
  ],
  exports: [AudioProductionService, MUSIC_PROVIDERS, FFMPEG_RUNNER],
})
export class ProductionModule {}
