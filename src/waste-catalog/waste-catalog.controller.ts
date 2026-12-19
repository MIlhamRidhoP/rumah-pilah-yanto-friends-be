import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { CatalogItemStatus, WasteCatalogCategory } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { PerluStaf, PerluStafGuard } from '../common/guards/perlu-staf.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { CreateCatalogItemDto } from './dto/create-catalog-item.dto';
import { UpdateCatalogItemDto } from './dto/update-catalog-item.dto';
import { ListCatalogQueryDto, PriceHistoryQueryDto } from './dto/list-catalog-query.dto';
import { UpdatePriceDto } from './dto/update-price.dto';
import { ImportCatalogDto } from './dto/import-catalog.dto';
import { WasteCatalogAdminService } from './waste-catalog-admin.service';
import { WasteCatalogService } from './waste-catalog.service';

@UseGuards(JwtAuthGuard)
@Controller('waste-catalog')
export class WasteCatalogController {
  constructor(
    private readonly wasteCatalogService: WasteCatalogService,
    private readonly adminService: WasteCatalogAdminService
  ) {}

  // Admin A3-D6: templat dan impor CSV katalog acuan (Super Admin). SEBELUM ':id'.
  @Get('import/template')
  importTemplate(@Res() res: Response) {
    const t = this.adminService.template();
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${t.filename}"`);
    res.setHeader('X-Export-Filename', t.filename);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Filename');
    res.send(t.csv);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: [], admin: true, pesan: 'Hanya Super Admin yang dapat mengimpor katalog acuan platform' })
  @Post('import')
  importCsv(@Body() dto: ImportCatalogDto, @CurrentUser() user: AuthUser) {
    return this.adminService.importCsv(dto.csv, dto.mode, user);
  }

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() query: ListCatalogQueryDto) {
    return this.wasteCatalogService.list(
      {
        komunitasId: query.komunitasId,
        category: query.category as WasteCatalogCategory | undefined,
        status: query.status as CatalogItemStatus | undefined,
        search: query.search,
        sortBy: query.sortBy,
        sortOrder: query.sortOrder,
        page: query.page,
        pageSize: query.pageSize
      },
      user
    );
  }

  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.wasteCatalogService.detail(id, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola katalog' })
  @Post()
  create(@Body() dto: CreateCatalogItemDto, @CurrentUser() user: AuthUser) {
    return this.wasteCatalogService.create(dto, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola katalog' })
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateCatalogItemDto, @CurrentUser() user: AuthUser) {
    return this.wasteCatalogService.update(id, dto, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola katalog' })
  @Patch(':id/price')
  updatePrice(@Param('id') id: string, @Body() dto: UpdatePriceDto, @CurrentUser() user: AuthUser) {
    return this.wasteCatalogService.updatePrice(id, dto, user);
  }

  // `reason` (body, opsional) wajib bila pelaku Admin global dan item milik komunitas (Admin A3).
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola katalog' })
  @Delete(':id/price-schedule')
  cancelScheduledPrice(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto?: { reason?: string }) {
    return this.wasteCatalogService.cancelScheduledPrice(id, user, dto?.reason);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola katalog' })
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto?: { reason?: string }) {
    return this.wasteCatalogService.remove(id, user, dto?.reason);
  }

  // Admin A3 (butir 8): harga item yang sama di semua komunitas (pagar wilayah). Admin global saja.
  @Get(':id/compare')
  compare(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.adminService.compare(id, user);
  }

  @Get(':id/price-timeline')
  priceTimeline(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.wasteCatalogService.priceTimeline(id, user);
  }

  @Get(':id/price-history')
  priceHistory(@Param('id') id: string, @CurrentUser() user: AuthUser, @Query() query: PriceHistoryQueryDto) {
    return this.wasteCatalogService.priceHistory(id, user, query.page, query.pageSize);
  }
}
