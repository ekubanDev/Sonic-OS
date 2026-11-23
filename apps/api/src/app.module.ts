import { Module, Controller, Get } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';

@Controller('health')
class HealthController {
  @Get()
  status() { return { status: 'ok', service: 'sonic-api' }; }
}

@Module({
  imports: [ConfigModule.forRoot({ isGlobal: true, envFilePath: '../../.env' })],
  controllers: [HealthController],
})
export class AppModule {}
