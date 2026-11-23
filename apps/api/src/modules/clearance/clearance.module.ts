import { Module } from '@nestjs/common';
import { ClearanceService } from './clearance.service';

@Module({ providers: [ClearanceService], exports: [ClearanceService] })
export class ClearanceModule {}
