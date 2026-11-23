import { Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module';
import { ClearanceModule } from '../clearance/clearance.module';
import { OriginalityModule } from '../originality/originality.module';
import {
  AgreementsController, ClaimsController, ClearancesController, ConsentsController, DisputesController, GrantsController, HoldersController, OriginalityController,
  RightsRecordsController, RightsSubjectsController,
} from './rights.controllers';
import { RightsVerifierService } from './rights-verifier.service';
import { RightsService } from './rights.service';

@Module({
  imports: [ClearanceModule, OriginalityModule, AgentsModule],
  providers: [RightsService, RightsVerifierService],
  controllers: [
    RightsSubjectsController, HoldersController, ClaimsController, AgreementsController, GrantsController, ConsentsController, DisputesController,
    RightsRecordsController, ClearancesController, OriginalityController,
  ],
  exports: [RightsService],
})
export class RightsModule {}
