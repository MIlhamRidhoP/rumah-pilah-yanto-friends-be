import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { GlobalRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { UpdatePointRulesDto } from './dto/update-point-rules.dto';
import { PointRulesService } from './point-rules.service';

@Controller('point-rules')
@UseGuards(JwtAuthGuard)
export class PointRulesController {
  constructor(private readonly pointRules: PointRulesService) {}

  @Get()
  get() {
    return this.pointRules.get();
  }

  @UseGuards(RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Put()
  update(@Body() dto: UpdatePointRulesDto, @CurrentUser() user: AuthUser) {
    return this.pointRules.update(dto, user.id);
  }
}
