import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { GlobalRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import {
  AdminA5Service,
  type AdminOrdersQuery,
  type AdminProcessingQuery,
  type AdminProductsQuery,
  type AdminSalesQuery
} from './admin-a5.service';
import { AdminSavedReportsService, type SavedReportInput } from './admin-saved-reports.service';

// Admin global saja; pagar wilayah ditegakkan di service. Rute statis ditulis sebelum rute berparameter.
@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
export class AdminA5Controller {
  constructor(
    private readonly service: AdminA5Service,
    private readonly saved: AdminSavedReportsService
  ) {}

  @Get('market/orders')
  orders(@Query() query: AdminOrdersQuery, @CurrentUser() user: AuthUser) {
    return this.service.listOrders(user, query);
  }

  @Get('market/products')
  products(@Query() query: AdminProductsQuery, @CurrentUser() user: AuthUser) {
    return this.service.listProducts(user, query);
  }

  @Patch('market/products/:id/status')
  productStatus(@Param('id') id: string, @Body() body: { status?: unknown; reason?: unknown }, @CurrentUser() user: AuthUser) {
    return this.service.setProductStatus(user, id, body);
  }

  @Get('processing/records')
  processing(@Query() query: AdminProcessingQuery, @CurrentUser() user: AuthUser) {
    return this.service.listProcessingRecords(user, query);
  }

  @Get('sales')
  sales(@Query() query: AdminSalesQuery, @CurrentUser() user: AuthUser) {
    return this.service.listSales(user, query);
  }

  @Get('platform-defaults')
  getDefaults(@CurrentUser() user: AuthUser) {
    return this.service.getPlatformDefaults(user);
  }

  @Put('platform-defaults')
  putDefaults(@Body() body: Record<string, unknown>, @CurrentUser() user: AuthUser) {
    return this.service.putPlatformDefaults(user, body);
  }

  @Get('saved-reports')
  listSaved(@Query() query: { page?: unknown; pageSize?: unknown }, @CurrentUser() user: AuthUser) {
    return this.saved.list(user, query);
  }

  @Post('saved-reports')
  createSaved(@Body() body: SavedReportInput, @CurrentUser() user: AuthUser) {
    return this.saved.create(user, body);
  }

  @Get('saved-reports/:id')
  getSaved(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.saved.get(user, id);
  }

  @Patch('saved-reports/:id')
  updateSaved(@Param('id') id: string, @Body() body: SavedReportInput, @CurrentUser() user: AuthUser) {
    return this.saved.update(user, id, body);
  }

  @Delete('saved-reports/:id')
  removeSaved(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.saved.remove(user, id);
  }
}
