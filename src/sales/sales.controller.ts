import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { KomunitasRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { KomunitasRoles } from '../common/decorators/komunitas-role.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { CancelSaleDto, CreateSaleDto, QueryBuyersDto, QuerySalesDto } from './dto/sales.dto';
import { SalesService } from './sales.service';

/**
 * Penjualan (keputusan pemilik 12 Des, section 21). Catat dan batal hanya Pengurus (admin global sesuai pagar wilayah di guard);
 * Petugas boleh melihat; Anggota 403 oleh KomunitasRoleGuard. Rute spesifik (stock, buyers) sebelum ':saleId'.
 */
@UseGuards(JwtAuthGuard, KomunitasRoleGuard)
@Controller('komunitas/:komunitasId/sales')
export class SalesController {
  constructor(private readonly sales: SalesService) {}

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Get('stock')
  stock(@Param('komunitasId') komunitasId: string) {
    return this.sales.stock(komunitasId);
  }

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Get('buyers')
  buyers(@Param('komunitasId') komunitasId: string, @Query() query: QueryBuyersDto) {
    return this.sales.buyers(komunitasId, query.channel);
  }

  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Post()
  create(@Param('komunitasId') komunitasId: string, @Body() dto: CreateSaleDto, @CurrentUser() user: AuthUser) {
    return this.sales.create(komunitasId, dto, user);
  }

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Get()
  list(@Param('komunitasId') komunitasId: string, @Query() query: QuerySalesDto) {
    return this.sales.list(komunitasId, query);
  }

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Get(':saleId')
  detail(@Param('komunitasId') komunitasId: string, @Param('saleId') saleId: string) {
    return this.sales.detail(komunitasId, saleId);
  }

  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Post(':saleId/cancel')
  cancel(
    @Param('komunitasId') komunitasId: string,
    @Param('saleId') saleId: string,
    @Body() dto: CancelSaleDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.sales.cancel(komunitasId, saleId, dto.reason, user);
  }
}
