import { Controller, Get, Optional, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { GlobalRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { sendExportFile } from '../common/export-file';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { ReportsExportService } from './reports-export.service';
import { parseCompare, ReportsService } from './reports.service';

/** C15: rentang tren 1-24 bulan (bawaan 6); nilai bukan angka memakai bawaan. */
const MAX_TREND_MONTHS = 24;
function trendMonths(raw: string | undefined): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return 6;
  return Math.min(MAX_TREND_MONTHS, Math.max(1, n));
}

/** Granularitas laporan lintas komunitas (penjualan/olahan). */
function granularityOf(raw: string | undefined): 'day' | 'week' | 'month' {
  return raw === 'day' || raw === 'week' ? raw : 'month';
}

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
@Controller('reports')
export class ReportsController {
  constructor(
    private readonly reportsService: ReportsService,
    @Optional() private readonly exportService?: ReportsExportService
  ) {}

  // Admin A1: `komunitasId` (satu komunitas) dan `compare=prev` (tambah previous + delta) opsional.
  @Get('summary')
  summary(
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('komunitasId') komunitasId?: string,
    @Query('compare') compare?: string,
    @CurrentUser() user?: AuthUser
  ) {
    return this.reportsService.getSummary(dateFrom, dateTo, user?.id, { komunitasId: komunitasId || undefined, compare });
  }

  // compare=prev mengubah bentuk menjadi { current, previous }; tanpa compare tetap larik.
  @Get('trend')
  trend(
    @Query('granularity') granularity: 'day' | 'week' | 'month' = 'month',
    @Query('months') months = '6',
    @Query('komunitasId') komunitasId?: string,
    @Query('compare') compare?: string,
    @CurrentUser() user?: AuthUser
  ) {
    const opts = { komunitasId: komunitasId || undefined };
    return parseCompare(compare)
      ? this.reportsService.getTrendCompare(granularity, trendMonths(months), user?.id, opts)
      : this.reportsService.getTrend(granularity, trendMonths(months), user?.id, opts);
  }

  @Get('by-region')
  byRegion(@Query('dateFrom') dateFrom?: string, @Query('dateTo') dateTo?: string, @CurrentUser() user?: AuthUser) {
    return this.reportsService.getByRegion(dateFrom, dateTo, user?.id);
  }

  @Get('by-waste-type')
  byWasteType(
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('komunitasId') komunitasId?: string,
    @Query('compare') compare?: string,
    @CurrentUser() user?: AuthUser
  ) {
    return this.reportsService.getByWasteType(dateFrom, dateTo, user?.id, { komunitasId: komunitasId || undefined, compare });
  }

  @Get('by-komunitas')
  byKomunitas(
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('komunitasId') komunitasId?: string,
    @CurrentUser() user?: AuthUser
  ) {
    return this.reportsService.getByKomunitas(dateFrom, dateTo, user?.id, { komunitasId: komunitasId || undefined });
  }

  @Get('sales')
  sales(
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('komunitasId') komunitasId?: string,
    @Query('granularity') granularity?: string,
    @CurrentUser() user?: AuthUser
  ) {
    return this.reportsService.getSales(dateFrom, dateTo, user?.id, {
      komunitasId: komunitasId || undefined,
      granularity: granularityOf(granularity)
    });
  }

  @Get('processing')
  processing(
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('komunitasId') komunitasId?: string,
    @Query('granularity') granularity?: string,
    @CurrentUser() user?: AuthUser
  ) {
    return this.reportsService.getProcessing(dateFrom, dateTo, user?.id, {
      komunitasId: komunitasId || undefined,
      granularity: granularityOf(granularity)
    });
  }

  // Berkas mentah (bukan envelope JSON): @Res() dipakai. Batas 10.000 baris; header X-Export-Truncated.
  @Get('export')
  async export(
    @Query('format') format: string | undefined,
    @Query('bagian') bagian: string | undefined,
    @Query('dateFrom') dateFrom: string | undefined,
    @Query('dateTo') dateTo: string | undefined,
    @Query('komunitasId') komunitasId: string | undefined,
    @Query('rincian') rincian: string | undefined,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
    // Parameter tambahan di akhir supaya pemanggil posisional lama tidak berubah.
    @Query('status') status?: string,
    @Query('typeId') typeId?: string
  ) {
    if (!this.exportService) throw new Error('ReportsExportService tidak tersedia');
    const file = await this.exportService.export({ format, bagian, dateFrom, dateTo, komunitasId, rincian, status, typeId }, user);
    sendExportFile(res, file);
  }
}
