import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppConfigService } from './app-config.service';
import { validateEnv } from './env.validation';
import { ENV_FILE_PATH } from './paths';

@Global()
@Module({
  imports: [ConfigModule.forRoot({ envFilePath: ENV_FILE_PATH, validate: validateEnv, cache: true })],
  providers: [AppConfigService],
  exports: [AppConfigService],
})
export class AppConfigModule {}
