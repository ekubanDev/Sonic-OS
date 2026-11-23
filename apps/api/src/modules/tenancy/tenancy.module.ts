import { Module } from '@nestjs/common';
import { TenancyController } from './tenancy.controller';
import { TenancyService } from './tenancy.service';

@Module({ providers: [TenancyService], controllers: [TenancyController], exports: [TenancyService] })
export class TenancyModule {}
