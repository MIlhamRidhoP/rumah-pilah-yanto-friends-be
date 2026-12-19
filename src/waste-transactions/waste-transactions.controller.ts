import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { KomunitasRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { KomunitasRoles } from '../common/decorators/komunitas-role.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PerluStaf, PerluStafGuard } from '../common/guards/perlu-staf.guard';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { BulkStatusDto } from './dto/bulk-status.dto';
import { DuplicateCheckDto } from './dto/duplicate-check.dto';
import { DeleteWasteTransactionDto } from './dto/delete-waste-transaction.dto';
import { CreateWasteTransactionDto } from './dto/create-waste-transaction.dto';
import { QueryWasteTransactionsDto } from './dto/query-waste-transactions.dto';
import { UpdateCashPaidDto } from './dto/update-cash-paid.dto';
import { UpdateSelfReportDto } from './dto/update-self-report.dto';
import { UpdateWasteTransactionStatusDto } from './dto/update-waste-transaction-status.dto';
import { parseExportFormat, sendExportFile } from '../common/export-file';
import { RemindDto } from './dto/remind.dto';
import { WasteTransactionsAdminService } from './waste-transactions-admin.service';
import { WasteTransactionsRingkasanService } from './waste-transactions-ringkasan.service';
import { WasteTransactionsService } from './waste-transactions.service';

@Controller('waste-transactions')
@UseGuards(JwtAuthGuard)
export class WasteTransactionsController {
  constructor(
    private readonly wasteTransactionsService: WasteTransactionsService,
    private readonly ringkasan: WasteTransactionsRingkasanService,
    private readonly admin: WasteTransactionsAdminService
  ) {}

  // PENGURUS is the tenant admin — strictly more privileged than PETUGAS — so a pengurus
  // recording a deposit is allowed too (the QA flow exposed this to them but the guard 403'd).
  @Post()
  @UseGuards(KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  create(@Body() dto: CreateWasteTransactionDto, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.create(dto, user);
  }

  // Pratinjau deteksi duplikat (HANYA MEMBACA; peringatan, bukan penolakan). Didaftarkan SEBELUM ':id'.
  @Post('duplicate-check')
  @UseGuards(KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  duplicateCheck(@Body() dto: DuplicateCheckDto, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.duplicateCheck(dto, user);
  }

  // "Lapor Mandiri" — an anggota self-reports a deposit; created as DRAFT and
  // only converted to real points once a pengurus verifies it. Can target any
  // komunitas (not just the reporter's own), so KomunitasRoleGuard can't apply here —
  // "is the caller an anggota anywhere" is checked inside the service instead.
  @Post('self-report')
  createSelfReport(@Body() dto: CreateWasteTransactionDto, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.createSelfReport(dto, user);
  }

  // Verifikasi massal: tiap id memakai jalur updateStatus yang sama (hak akses, pagar wilayah, aturan pencatat, 409 nilai katalog),
  // satu transaksi per setoran; hasil sebagian gagal. Hak akses diperiksa per setoran di service. Didaftarkan SEBELUM ':id'.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PETUGAS', 'PENGURUS'], admin: true, pesan: 'Hanya Petugas atau Pengurus komunitas yang dapat memproses setoran' })
  @Post('bulk-status')
  bulkStatus(@Body() dto: BulkStatusDto, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.bulkVerify(dto.ids, user);
  }

  // komunitasId arrives as a query param here, so KomunitasRoleGuard (which only reads
  // route params / body) can't be used — access + anggota-only scoping is checked
  // manually inside the service instead.
  @Get()
  findMany(@Query() query: QueryWasteTransactionsDto, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.findMany(query, user);
  }

  // M3: sumber kebenaran pratinjau poin (aturan platform + hasil hitung BE). Didaftarkan SEBELUM ':id'. Hanya membaca.
  // `weightKg` = total berat KG satu setoran (satu nasabah); bonus keaktifan dihitung SEKALI per setoran.
  @Get('points-preview')
  pointsPreview(@Query('weightKg') weightKg?: string) {
    return this.wasteTransactionsService.previewPoints(weightKg);
  }

  // Ringkasan Admin Setoran (hitungan per status, menunggu lama, per komunitas). Didaftarkan SEBELUM ':id'.
  // Filter sama dengan daftar; akses diperiksa di service (admin global dipagari wilayah, atau PENGURUS/PETUGAS komunitasnya).
  @Get('summary')
  summary(@Query() query: QueryWasteTransactionsDto, @CurrentUser() user: AuthUser) {
    return this.ringkasan.summary(query, user);
  }

  // Ekspor setoran (admin global saja, dipagari wilayah). Tanpa `format` = CSV lama (kolom snake_case); format=csv|xlsx|pdf memakai
  // renderExport bersama (Admin A3). @Res() dipakai agar tidak dibungkus envelope JSON. PDF tanpa Content-Disposition (lihat sendExportFile).
  @Get('export')
  async exportCsv(
    @Query() query: QueryWasteTransactionsDto,
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
    @Query('format') formatRaw?: string
  ) {
    if (formatRaw === undefined || formatRaw === '') {
      const result = await this.ringkasan.exportCsv(query, user);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
      res.setHeader('X-Export-Count', String(result.count));
      res.setHeader('X-Export-Truncated', String(result.truncated));
      res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Count, X-Export-Truncated');
      res.send(result.csv);
      return;
    }
    sendExportFile(res, await this.ringkasan.exportFile(query, user, parseExportFormat(formatRaw)));
  }

  // Admin A3 (butir 4): "Ingatkan Petugas" per komunitas atau per setoran; throttle 1x/24 jam. Admin global saja. SEBELUM ':id'.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: [], admin: true, pesan: 'Hanya Admin yang dapat mengingatkan Petugas' })
  @Post('remind')
  remind(@Body() dto: RemindDto, @CurrentUser() user: AuthUser) {
    return this.admin.remind(dto, user);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.findOne(id, user);
  }

  // Audit trail of corrections/status changes/deletion for this transaction — same access
  // rule as findOne (global admin or a member of the owning komunitas).
  @Get(':id/logs')
  getLogs(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.getLogs(id, user);
  }

  // Ownership + status (must still be SUBMITTED) checked inside the service, same reason as findMany/updateStatus.
  @Patch(':id')
  updateSelfReport(@Param('id') id: string, @Body() dto: UpdateSelfReportDto, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.updateSelfReport(id, dto, user);
  }

  // Staff corrects a deposit's lines/weight/notes: pengurus/petugas/admin while it's still
  // SUBMITTED; pengurus/admin only once VERIFIED (which re-runs the points math). See service.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PETUGAS', 'PENGURUS'], admin: true, pesan: 'Hanya Petugas atau Pengurus komunitas yang dapat mengoreksi setoran' })
  @Patch(':id/correct')
  correct(@Param('id') id: string, @Body() dto: UpdateSelfReportDto, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.correctByStaff(id, dto, user);
  }

  // Pratinjau dampak koreksi (HANYA MEMBACA): body sama dengan PATCH :id/correct, hak akses sama. Respons: nilai/poin sebelum-sesudah, saldo, dan wouldBeRejected.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PETUGAS', 'PENGURUS'], admin: true, pesan: 'Hanya Petugas atau Pengurus komunitas yang dapat mengoreksi setoran' })
  @Post(':id/correct/preview')
  previewCorrection(@Param('id') id: string, @Body() dto: UpdateSelfReportDto, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.previewCorrection(id, dto, user);
  }

  // Pratinjau dampak hapus (HANYA MEMBACA): hak akses sama dengan DELETE :id; blockers = alasan hapus pasti gagal.
  @Get(':id/delete/preview')
  previewDelete(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.previewDelete(id, user);
  }

  // Either an anggota cancelling their own pending self-report, or a pengurus/admin hard-deleting
  // a transaction after the fact (reversing any points already paid out) — see service for the split.
  @Delete(':id')
  remove(@Param('id') id: string, @Body() dto: DeleteWasteTransactionDto | undefined, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.remove(id, user, dto?.reason);
  }

  // Pengurus marks the cash share as handed over (or undoes it) — PENGURUS check lives in the service.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PETUGAS', 'PENGURUS'], admin: true, pesan: 'Hanya Petugas atau Pengurus komunitas yang dapat memproses setoran' })
  @Patch(':id/cash-paid')
  setCashPaid(@Param('id') id: string, @Body() dto: UpdateCashPaidDto, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.setCashPaid(id, dto.paid, user);
  }

  // Same reason as findMany: the komunitas that owns :id is only known after loading
  // the transaction, so the PENGURUS check happens inside the service.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PETUGAS', 'PENGURUS'], admin: true, pesan: 'Hanya Petugas atau Pengurus komunitas yang dapat memproses setoran' })
  @Patch(':id/status')
  updateStatus(@Param('id') id: string, @Body() dto: UpdateWasteTransactionStatusDto, @CurrentUser() user: AuthUser) {
    return this.wasteTransactionsService.updateStatus(id, dto.status, user, dto.reason, dto.keputusanNilai);
  }
}
