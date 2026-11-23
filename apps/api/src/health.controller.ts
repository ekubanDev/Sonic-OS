import { Controller, Get } from '@nestjs/common';
import { Public } from './common/request-context';

@Public()
@Controller('health')
export class HealthController {
  @Get()
  status() {
    return { status: 'ok', service: 'sonic-api' };
  }
}
