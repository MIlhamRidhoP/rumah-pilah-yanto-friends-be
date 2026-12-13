import { Controller, Get, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { GlobalRole, KomunitasRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { KomunitasRoles } from '../common/decorators/komunitas-role.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { parseExportFormat, sendExportFile } from '../common/export-file';
import { AuditLogService } from './audit-log.service';
import { QueryAuditLogsDto } from './dto/query-audit-logs.dto';
import { QueryKomunitasAuditLogsDto } from './dto/query-komunitas-audit-logs.dto';

// Admin global lolos guard peran; Cakupan ditegakkan di service: Super Admin semua entri; Admin Wilayah hanya entri berkomunitas sewilayah; tanpa wilayah 403.
@Controller('audit-logs')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
export class AuditLogController {
  constructor(private readonly auditLogService: AuditLogService) {}

  @Get()
  list(@Query() query: QueryAuditLogsDto, @CurrentUser() user: AuthUser) {
    return this.auditLogService.list(query, user);
  }

  // Rute statis didaftarkan SEBELUM ':id'.
  @Get('actions')
  actions(@CurrentUser() user: AuthUser) {
    return this.auditLogService.actions(user);
  }

  // Berkas mentah (bukan envelope JSON): @Res() dipakai. `format` = csv (bawaan) | xlsx | pdf (Admin A1).
  @Get('export')
  async exportCsv(
    @Query() query: QueryAuditLogsDto,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
    @Query('format') formatRaw?: string
  ) {
    const format = parseExportFormat(formatRaw);
    if (format === 'csv') {
      const result = await this.auditLogService.exportCsv(query, user);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
      res.setHeader('X-Export-Count', String(result.count));
      res.setHeader('X-Export-Truncated', String(result.truncated));
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Count, X-Export-Truncated');
      res.send(result.csv);
      return;
    }
    const file = await this.auditLogService.exportFile(query, user, format);
    sendExportFile(res, file);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.auditLogService.findOne(id, user);
  }
}

// Jejak audit per komunitas untuk Pengurus. Admin global lolos dengan pagar wilayah di KomunitasRoleGuard. Tanpa email pelaku.
@Controller('komunitas/:komunitasId/audit-logs')
@UseGuards(JwtAuthGuard, KomunitasRoleGuard)
@KomunitasRoles(KomunitasRole.PENGURUS)
export class KomunitasAuditLogController {
  constructor(private readonly auditLogService: AuditLogService) {}

  @Get()
  list(@Param('komunitasId') komunitasId: string, @Query() query: QueryKomunitasAuditLogsDto) {
    return this.auditLogService.listForKomunitas(komunitasId, query);
  }

  @Get('actions')
  actions(@Param('komunitasId') komunitasId: string) {
    return this.auditLogService.actionsForKomunitas(komunitasId);
  }
}
