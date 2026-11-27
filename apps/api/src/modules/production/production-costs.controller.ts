import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import { Auth, AuthContext } from '../../common/request-context';
import { RequirePermissions } from '../rbac/permissions';
import { ProductionCostsService } from './production-costs.service';

/** Cost visibility. Money figures are restricted to people with production_costs:read. */
@Controller('production')
export class ProductionCostsController {
  constructor(private readonly costs: ProductionCostsService) {}

  @Get('costs') @RequirePermissions('production_costs:read')
  tenant(@Auth() a: AuthContext) { return this.costs.forTenant(a); }

  @Get('jobs/:id/costs') @RequirePermissions('production_costs:read')
  job(@Auth() a: AuthContext, @Param('id', ParseUUIDPipe) id: string) { return this.costs.forJob(a, id); }
}
