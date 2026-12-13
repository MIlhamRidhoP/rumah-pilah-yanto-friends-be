import { Body, Controller, Get, Post, Put, Query, UseGuards } from '@nestjs/common';
import { GlobalRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { AdminA1Service } from './admin-a1.service';
import { CancelReviewBulkDto, ReviewBulkDto } from './dto/admin-a1.dto';
import type { AnomalyRules } from '../komunitas/anomali-rules';

// Admin global saja; pagar wilayah dan 403 REGIONAL_ADMIN tanpa regionScope ditegakkan di service.
@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
export class AdminA1Controller {
  constructor(private readonly service: AdminA1Service) {}

  @Post('anomalies/review-bulk')
  reviewBulk(@Body() dto: ReviewBulkDto, @CurrentUser() user: AuthUser) {
    return this.service.reviewBulk(dto, user);
  }

  // Pembatalan tanda tinjau massal (POST, bukan DELETE, karena membawa daftar butir di badan).
  @Post('anomalies/review-bulk/cancel')
  cancelReviewBulk(@Body() dto: CancelReviewBulkDto, @CurrentUser() user: AuthUser) {
    return this.service.cancelReviewBulk(dto, user);
  }

  @Get('anomaly-rules')
  getRules(@CurrentUser() user: AuthUser) {
    return this.service.getRules(user);
  }

  @Put('anomaly-rules')
  putRules(@Body() body: Partial<Record<keyof AnomalyRules, unknown>>, @CurrentUser() user: AuthUser) {
    return this.service.putRules(body, user);
  }

  @Get('komunitas/map')
  map(@Query('dateFrom') dateFrom: string | undefined, @Query('dateTo') dateTo: string | undefined, @CurrentUser() user: AuthUser) {
    return this.service.komunitasMap(user, { dateFrom, dateTo });
  }

  @Get('market/summary')
  market(@Query('dateFrom') dateFrom: string | undefined, @Query('dateTo') dateTo: string | undefined, @CurrentUser() user: AuthUser) {
    return this.service.marketSummary(user, { dateFrom, dateTo });
  }

  @Get('processing/summary')
  processing(@CurrentUser() user: AuthUser) {
    return this.service.processingSummary(user);
  }
}
