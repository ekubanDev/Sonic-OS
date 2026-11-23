import { Module } from '@nestjs/common';
import { ClearanceModule } from '../clearance/clearance.module';
import { OriginalityModule } from '../originality/originality.module';
import {
  AgreementsController, ClaimsController, ClearancesController, ConsentsController, DisputesController, GrantsController, HoldersController, OriginalityController,
  RightsRecordsController, RightsSubjectsController,
} from './rights.controllers';
import { RightsService } from './rights.service';

@Module({
  imports: [ClearanceModule, OriginalityModule],
  providers: [RightsService],
  controllers: [
    RightsSubjectsController, HoldersController, ClaimsController, AgreementsController, GrantsController, ConsentsController, DisputesController,
    RightsRecordsController, ClearancesController, OriginalityController,
  ],
  exports: [RightsService],
})
export class RightsModule {}
