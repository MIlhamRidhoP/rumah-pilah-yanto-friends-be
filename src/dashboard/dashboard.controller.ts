import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { GlobalRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { DashboardService } from './dashboard.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboardService: DashboardService) {}

  @Get('kpis')
  kpis(@CurrentUser() user: AuthUser, @Query('dateFrom') dateFrom?: string, @Query('dateTo') dateTo?: string) {
    return this.dashboardService.getKpis(user.id, { dateFrom, dateTo });
  }

  @Get('waste-trend')
  wasteTrend(@CurrentUser() user: AuthUser, @Query('dateFrom') dateFrom?: string, @Query('dateTo') dateTo?: string) {
    return this.dashboardService.getWasteTrend(user.id, { dateFrom, dateTo });
  }

  @Get('top-komunitas')
  topKomunitas(@CurrentUser() user: AuthUser, @Query('dateFrom') dateFrom?: string, @Query('dateTo') dateTo?: string) {
    return this.dashboardService.getTopKomunitas(user.id, { dateFrom, dateTo });
  }

  @Get('waste-type-breakdown')
  wasteTypeBreakdown(@CurrentUser() user: AuthUser, @Query('dateFrom') dateFrom?: string, @Query('dateTo') dateTo?: string) {
    return this.dashboardService.getWasteTypeBreakdown(user.id, { dateFrom, dateTo });
  }

  @Get('recent-activity')
  recentActivity(@CurrentUser() user: AuthUser, @Query('dateFrom') dateFrom?: string, @Query('dateTo') dateTo?: string) {
    return this.dashboardService.getRecentActivity(user.id, { dateFrom, dateTo });
  }
}
