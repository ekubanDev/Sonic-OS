import { Global, Module } from '@nestjs/common';
import { AppConfigService } from '../../config/app-config.service';
import { FakeObjectStore } from './fake-object-store';
import { MediaService } from './media.service';
import { OBJECT_STORE, ObjectStore } from './object-store';
import { S3ObjectStore } from './s3-object-store';

export function objectStoreFactory(config: AppConfigService): ObjectStore {
  if (config.get('STORAGE_PROVIDER') === 'fake') return new FakeObjectStore();
  return new S3ObjectStore({
    endpoint: config.get('S3_ENDPOINT'),
    region: config.get('S3_REGION'),
    bucket: config.get('S3_BUCKET'),
    accessKeyId: config.get('S3_ACCESS_KEY')!,
    secretAccessKey: config.get('S3_SECRET_KEY')!,
    forcePathStyle: config.get('S3_FORCE_PATH_STYLE'),
  });
}

@Global()
@Module({
  providers: [{ provide: OBJECT_STORE, inject: [AppConfigService], useFactory: objectStoreFactory }, MediaService],
  exports: [OBJECT_STORE, MediaService],
})
export class StorageModule {}
