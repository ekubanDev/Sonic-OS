import { Module } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service';
import { ANCHOR_STORE, AnchorStore, FakeAnchorStore, S3AnchorStore } from './anchor-store';
import { EvidenceAnchorController } from './evidence-anchor.controller';
import { EvidenceAnchorService } from './evidence-anchor.service';

export function anchorStoreFactory(config: AppConfigService): AnchorStore {
  if (config.get('STORAGE_PROVIDER') === 'fake') return new FakeAnchorStore();
  return new S3AnchorStore({
    endpoint: config.get('S3_ENDPOINT'), region: config.get('S3_REGION'), bucket: config.get('S3_ANCHOR_BUCKET'),
    accessKeyId: config.get('S3_ACCESS_KEY')!, secretAccessKey: config.get('S3_SECRET_KEY')!, forcePathStyle: config.get('S3_FORCE_PATH_STYLE'),
  });
}

@Module({
  providers: [{ provide: ANCHOR_STORE, inject: [AppConfigService], useFactory: anchorStoreFactory }, EvidenceAnchorService],
  controllers: [EvidenceAnchorController],
  exports: [EvidenceAnchorService, ANCHOR_STORE],
})
export class EvidenceAnchorModule {}
