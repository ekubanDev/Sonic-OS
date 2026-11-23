import { Module } from '@nestjs/common';
import { OriginalityService } from './originality.service';

/**
 * Audio fingerprinting is a plug-in: provide AUDIO_FINGERPRINT_PROVIDER from a
 * module that has an authorised reference corpus and an analyser. SONIC ships none.
 */
@Module({ providers: [OriginalityService], exports: [OriginalityService] })
export class OriginalityModule {}
