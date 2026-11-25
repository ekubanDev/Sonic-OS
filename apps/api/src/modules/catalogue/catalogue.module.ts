import { Module } from '@nestjs/common';
import { ClearanceModule } from '../clearance/clearance.module';
import { ArtistsController, AssetsController, RecordingsController, ReleasesController, RemediationsController, VideosController, WorksController } from './catalogue.controllers';
import { CatalogueService } from './catalogue.service';

@Module({
  imports: [ClearanceModule],
  providers: [CatalogueService],
  controllers: [ArtistsController, WorksController, RecordingsController, VideosController, AssetsController, ReleasesController, RemediationsController],
  exports: [CatalogueService],
})
export class CatalogueModule {}
