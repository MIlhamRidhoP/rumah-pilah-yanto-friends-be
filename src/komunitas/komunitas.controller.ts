import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Optional,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { KomunitasRole as PrismaKomunitasRole, VerificationStatus } from '@green-community/database';
import { AuthUser, GlobalRole, KomunitasRole } from '@green-community/types';
import { AUTH_THROTTLE } from '../auth/auth-throttle';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { KomunitasRoles } from '../common/decorators/komunitas-role.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { OptionalJwtAuthGuard } from '../common/guards/optional-jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { parseExportFormat, sendExportFile } from '../common/export-file';
import { BulkKomunitasDto } from './dto/bulk-komunitas.dto';
import { RestoreKomunitasDto } from './dto/restore-komunitas.dto';
import { UnsuspendKomunitasDto } from './dto/unsuspend-komunitas.dto';
import { extractBearer } from '../common/http/extract-bearer';
import { detectImageExtension, MAX_UPLOAD_BYTES, MediaService } from '../media/media.service';
import { AnomaliService } from './anomali.service';
import { AntreanService } from './antrean.service';
import { MonitoringService } from './monitoring.service';
import { ReviewAnomalyDto } from './dto/review-anomaly.dto';
import { AddMemberDto } from './dto/add-member.dto';
import { CreateLinkDto } from './dto/create-link.dto';
import { DeleteKomunitasDto } from './dto/delete-komunitas.dto';
import { RemoveMemberDto } from './dto/remove-member.dto';
import { UpdateMemberRoleDto } from './dto/update-member-role.dto';
import { RegisterKomunitasDto } from './dto/register-komunitas.dto';
import { ResubmitKomunitasDto, ResubmitKomunitasPreviewDto } from './dto/resubmit-komunitas.dto';
import { UpdateKomunitasDto } from './dto/update-komunitas.dto';
import { UpdateLinkDto } from './dto/update-link.dto';
import { SetPaperTotalDto } from './dto/set-paper-total.dto';
import { UpdateWithdrawRuleDto } from './dto/update-withdraw-rule.dto';
import { RequestJoinDto } from './dto/request-join.dto';
import { ResolveJoinRequestDto } from './dto/resolve-join-request.dto';
import { RespondInvitationDto } from './dto/respond-invitation.dto';
import { SuspendKomunitasDto } from './dto/suspend-komunitas.dto';
import { UpdateMemberStatusDto } from './dto/update-member-status.dto';
import { UpdateMemberWithdrawExemptDto } from './dto/update-member-withdraw-exempt.dto';
import { VerifyKomunitasDto } from './dto/verify-komunitas.dto';
import { KomunitasService } from './komunitas.service';
import { PetugasStatsService } from './petugas-stats.service';
import { RekapService } from './rekap.service';
import { WeighSessionsService } from './weigh-sessions.service';
import { SetCountedByDto } from './dto/set-counted-by.dto';

@Controller('komunitas')
export class KomunitasController {
  constructor(
    private readonly komunitasService: KomunitasService,
    private readonly mediaService: MediaService,
    @Optional() private readonly weighSessionsService?: WeighSessionsService,
    @Optional() private readonly rekapService?: RekapService,
    @Optional() private readonly petugasStatsService?: PetugasStatsService,
    @Optional() private readonly antreanService?: AntreanService,
    @Optional() private readonly anomaliService?: AnomaliService,
    @Optional() private readonly monitoringService?: MonitoringService
  ) {}

  private requireRekap(): RekapService {
    if (!this.rekapService) throw new Error('RekapService tidak tersedia');
    return this.rekapService;
  }

  private requireWeighSessions(): WeighSessionsService {
    if (!this.weighSessionsService) throw new Error('WeighSessionsService tidak tersedia');
    return this.weighSessionsService;
  }

  @UseGuards(JwtAuthGuard)
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @Query('search') search?: string,
    @Query('verificationStatus') verificationStatus?: VerificationStatus,
    @Query('kecamatan') kecamatan?: string,
    @Query('suspended') suspended?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    // Admin A2 (hanya berlaku untuk admin global): periode agregat, mode hadiah, filter perhatian.
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('rewardDisplay') rewardDisplay?: string,
    @Query('attention') attention?: string
  ) {
    return this.komunitasService.list({
      // UA02: pengguna biasa (Jelajah, Gabung Komunitas) hanya melihat komunitas APPROVED; konsol admin tetap melihat semua status.
      publicOnly: !user.globalRole,
      adminActorId: user.globalRole ? user.id : undefined,
      search,
      verificationStatus,
      kecamatan,
      suspended,
      sortBy,
      sortOrder,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
      ...(user.globalRole ? { dateFrom, dateTo, rewardDisplay, attention } : {})
    });
  }

  // Admin A2 (butir 9): ekspor daftar komunitas csv|xlsx|pdf. Berkas mentah (@Res), bukan envelope JSON; sebelum ':id'.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Get('export')
  async exportList(
    @CurrentUser() user: AuthUser,
    @Res() res: Response,
    @Query('format') formatRaw?: string,
    @Query('search') search?: string,
    @Query('verificationStatus') verificationStatus?: VerificationStatus,
    @Query('kecamatan') kecamatan?: string,
    @Query('suspended') suspended?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('dateFrom') dateFrom?: string,
    @Query('dateTo') dateTo?: string,
    @Query('rewardDisplay') rewardDisplay?: string,
    @Query('attention') attention?: string
  ) {
    const format = parseExportFormat(formatRaw);
    const file = await this.komunitasService.exportFile(
      { search, verificationStatus, kecamatan, suspended, sortBy, sortOrder, dateFrom, dateTo, rewardDisplay, attention },
      user,
      format
    );
    sendExportFile(res, file);
  }

  // Admin A2-D6: aksi massal (maks. 100 komunitas, alasan wajib). Hasil per komunitas; yang gagal dilewati. Rute POST statis, tidak bentrok dengan ':id/...'.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Post('bulk-suspend')
  bulkSuspend(@Body() dto: BulkKomunitasDto, @CurrentUser() user: AuthUser) {
    return this.komunitasService.bulkSuspend(dto.komunitasIds, dto.reason, user);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Post('bulk-unsuspend')
  bulkUnsuspend(@Body() dto: BulkKomunitasDto, @CurrentUser() user: AuthUser) {
    return this.komunitasService.bulkUnsuspend(dto.komunitasIds, dto.reason, user);
  }

  // Jelajah Komunitas (Linkage, PWA Anggota): daftar publik komunitas lain tanpa data internal. Harus sebelum ':id'.
  @UseGuards(JwtAuthGuard)
  @Get('jelajah')
  jelajah(
    @CurrentUser() user: AuthUser,
    @Query('search') search?: string,
    @Query('kecamatan') kecamatan?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string
  ) {
    return this.komunitasService.jelajah(user, {
      search,
      kecamatan,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined
    });
  }

  // Publik. Admin A2 (butir 6): JWT opsional; bila pemanggil Admin Wilayah, kecamatan wajib di wilayah tugasnya (service).
  // Dibatasi laju seperti resubmit: endpoint publik yang membuat akun, komunitas, dan mengirim OTP.
  @UseGuards(OptionalJwtAuthGuard, ThrottlerGuard)
  @Throttle({ default: AUTH_THROTTLE.login })
  @Post('register')
  register(@Body() dto: RegisterKomunitasDto, @CurrentUser() user?: AuthUser | null) {
    return this.komunitasService.register(dto, user);
  }

  // Keputusan tim No. 62 & 77: perbaiki dan ajukan ulang pendaftaran komunitas REJECTED memakai akun yang sama (dibatasi laju).
  @UseGuards(ThrottlerGuard)
  @Throttle({ default: AUTH_THROTTLE.login })
  @Post('resubmit/preview')
  resubmitPreview(@Body() dto: ResubmitKomunitasPreviewDto) {
    return this.komunitasService.resubmitPreview(dto);
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: AUTH_THROTTLE.login })
  @Post('resubmit')
  resubmit(@Body() dto: ResubmitKomunitasDto) {
    return this.komunitasService.resubmit(dto);
  }

  // A07: wajib `Authorization: Bearer <photoUploadToken>` dari respons POST /komunitas/register (bukan token login).
  @Post('register/:komunitasId/upload-photo')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_UPLOAD_BYTES } }))
  async uploadRegistrationPhoto(
    @Param('komunitasId') komunitasId: string,
    @UploadedFile() file: Express.Multer.File,
    @Headers('authorization') authorization?: string
  ) {
    await this.komunitasService.assertRegistrationPhotoAllowed(komunitasId, extractBearer({ headers: { authorization } }));
    if (!file) throw new BadRequestException('File foto wajib diunggah');
    if (file.size > MAX_UPLOAD_BYTES) {
      throw new BadRequestException('Ukuran foto melebihi 10 MB');
    }
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      throw new BadRequestException('Format foto harus JPEG, PNG, atau WebP');
    }
    // Keputusan tim No. 44: periksa isi berkas (magic bytes), bukan hanya mimetype atau nama ekstensi.
    const detected = detectImageExtension(file.buffer);
    if (!detected || !['jpg', 'png', 'webp'].includes(detected)) {
      throw new BadRequestException('Berkas harus berupa gambar JPEG, PNG, atau WebP');
    }
    const { url } = await this.mediaService.saveUpload(file, 'community', komunitasId);
    await this.komunitasService.attachRegistrationPhoto(komunitasId, url);
    return { url };
  }

  // Must be registered before the ':id' route below — otherwise 'join-requests'
  // would be swallowed as an :id param.
  @UseGuards(JwtAuthGuard)
  @Get('join-requests/mine')
  listMyJoinRequests(@CurrentUser() user: AuthUser) {
    return this.komunitasService.listMyJoinRequests(user.id);
  }

  // Keputusan tim No. 16: rute undangan pengguna didaftarkan sebelum ':id'.
  @UseGuards(JwtAuthGuard)
  @Get('invitations/mine')
  listMyInvitations(@CurrentUser() user: AuthUser) {
    return this.komunitasService.listMyInvitations(user);
  }

  @UseGuards(JwtAuthGuard)
  @Post('invitations/:invitationId/respond')
  respondInvitation(@Param('invitationId') invitationId: string, @Body() dto: RespondInvitationDto, @CurrentUser() user: AuthUser) {
    return this.komunitasService.respondInvitation(invitationId, dto, user);
  }

  // Sebelum ':id'. Hanya baca; admin global, dipagari wilayah di service.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Get('attention')
  attention(@CurrentUser() user: AuthUser) {
    return this.komunitasService.attention(user.id);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Get('stats-admin')
  statsAdmin(@CurrentUser() user: AuthUser) {
    return this.komunitasService.statsAdmin(user.id);
  }

  // Also before ':id' — 'deleted' must not be read as a komunitas id.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Get('deleted')
  listDeleted(
    @CurrentUser() user: AuthUser,
    @Query('search') search?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string
  ) {
    return this.komunitasService.listDeleted(user, {
      search,
      sortBy,
      sortOrder,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined
    });
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    // B06: kolom internal admin hanya untuk admin global (lihat findOneForViewer).
    return this.komunitasService.findOneForViewer(id, user);
  }

  // Keputusan tim No. 8: pratinjau konversi saldo tabungan ke poin sebelum beralih ke mode Poin.
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Get(':komunitasId/reward-display/conversion-preview')
  previewRewardConversion(@Param('komunitasId') komunitasId: string) {
    return this.komunitasService.previewRewardConversion(komunitasId);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Patch(':komunitasId')
  update(@Param('komunitasId') komunitasId: string, @Body() dto: UpdateKomunitasDto, @CurrentUser() user: AuthUser) {
    // D21: foto komunitas hanya dari penyimpanan sendiri (unggahan pendaftaran `community/<id>/` atau /media/upload `community/`).
    if (
      dto.photoUrl &&
      !this.mediaService.isOwnMediaUrl(dto.photoUrl, `community/${komunitasId}`) &&
      !this.mediaService.isOwnMediaUrl(dto.photoUrl, 'community')
    ) {
      throw new BadRequestException('Foto komunitas harus diunggah lewat aplikasi');
    }
    // Pengurus tahap 6: batas poin event hanya diatur Admin; Pengurus yang mengirimnya ditolak (bukan diabaikan diam-diam).
    if (dto.eventPointsMax !== undefined && !user.globalRole) {
      throw new ForbiddenException('Batas poin event hanya dapat diubah Admin');
    }
    return this.komunitasService.update(komunitasId, dto, user.id, user);
  }

  // Syarat setor untuk penarikan tabungan. Hanya PENGURUS komunitas itu (pemeriksaan ketat ada di service; admin global tidak).
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Patch(':komunitasId/withdraw-rule')
  updateWithdrawRule(@Param('komunitasId') komunitasId: string, @Body() dto: UpdateWithdrawRuleDto, @CurrentUser() user: AuthUser) {
    return this.komunitasService.updateWithdrawRule(komunitasId, dto, user);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/name-history')
  listNameHistory(@Param('id') id: string) {
    return this.komunitasService.listNameHistory(id);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/facility-history')
  listFacilityHistory(@Param('id') id: string) {
    return this.komunitasService.listFacilityHistory(id);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Post(':id/verify')
  verify(@Param('id') id: string, @Body() dto: VerifyKomunitasDto, @CurrentUser() user: AuthUser) {
    return this.komunitasService.verify(id, dto, user);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Delete(':id')
  remove(@Param('id') id: string, @Body() dto: DeleteKomunitasDto, @CurrentUser() user: AuthUser) {
    return this.komunitasService.softDelete(id, dto, user);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Post(':id/suspend')
  suspend(@Param('id') id: string, @Body() dto: SuspendKomunitasDto, @CurrentUser() user: AuthUser) {
    return this.komunitasService.suspend(id, dto, user);
  }

  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Post(':id/unsuspend')
  unsuspend(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto?: UnsuspendKomunitasDto) {
    return this.komunitasService.unsuspend(id, user, dto?.reason);
  }

  // Admin A2 (butir 4): prasyarat hapus komunitas ({bisaDihapus, syarat[]}); pagar wilayah di service.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Get(':id/delete-check')
  deleteCheck(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.komunitasService.deleteCheck(id, user);
  }

  // Admin A2 (butir 5, A2-D3): pulihkan komunitas terhapus; khusus Super Admin, maksimal 30 hari.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
  @Post(':id/restore')
  restore(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto?: RestoreKomunitasDto) {
    return this.komunitasService.restore(id, user, dto?.reason);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/members/public')
  listPublicMembers(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.komunitasService.listPublicMembers(id, user);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Get(':komunitasId/members')
  listMembers(
    @Param('komunitasId') komunitasId: string,
    @Query('role') role?: PrismaKomunitasRole,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string
  ) {
    return this.komunitasService.listMembers(komunitasId, role, page ? Number(page) : undefined, pageSize ? Number(pageSize) : undefined);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Post(':komunitasId/members')
  addMember(@Param('komunitasId') komunitasId: string, @Body() dto: AddMemberDto, @CurrentUser() user: AuthUser) {
    return this.komunitasService.addMember(komunitasId, dto, user.id);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Get(':komunitasId/invitations')
  listKomunitasInvitations(@Param('komunitasId') komunitasId: string) {
    return this.komunitasService.listKomunitasInvitations(komunitasId);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Delete(':komunitasId/invitations/:invitationId')
  cancelInvitation(@Param('komunitasId') komunitasId: string, @Param('invitationId') invitationId: string, @CurrentUser() user: AuthUser) {
    return this.komunitasService.cancelInvitation(komunitasId, invitationId, user.id);
  }

  // Tandai anggota lama/baru untuk syarat tarik tabungan. PENGURUS komunitas itu atau admin sewilayah (guard); Pengurus tidak boleh mengubah miliknya sendiri (service).
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Patch(':komunitasId/members/:membershipId/withdraw-exempt')
  updateMemberWithdrawExempt(
    @Param('komunitasId') komunitasId: string,
    @Param('membershipId') membershipId: string,
    @Body() dto: UpdateMemberWithdrawExemptDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.komunitasService.updateMemberWithdrawExempt(komunitasId, membershipId, dto, user);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Patch(':komunitasId/members/:membershipId/status')
  updateMemberStatus(
    @Param('komunitasId') komunitasId: string,
    @Param('membershipId') membershipId: string,
    @Body() dto: UpdateMemberStatusDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.komunitasService.updateMemberStatus(komunitasId, membershipId, dto, user);
  }

  // Ubah peran oleh Pengurus (naik/turun); respons memuat peran tertinggi baru.
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Patch(':komunitasId/members/:membershipId/role')
  changeMemberRole(
    @Param('komunitasId') komunitasId: string,
    @Param('membershipId') membershipId: string,
    @Body() dto: UpdateMemberRoleDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.komunitasService.changeMemberRole(komunitasId, membershipId, dto, user);
  }

  // Pratinjau dampak menonaktifkan anggota: saldo, setoran menunggu, pengajuan pencairan menunggu.
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Get(':komunitasId/members/:membershipId/deactivation-impact')
  deactivationImpact(@Param('komunitasId') komunitasId: string, @Param('membershipId') membershipId: string) {
    return this.komunitasService.deactivationImpact(komunitasId, membershipId);
  }

  // Atur ulang sandi Anggota/Petugas oleh Pengurus: sandi sementara dikembalikan sekali; wajib ganti saat masuk (sakelar pengurusCanResetPassword).
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Post(':komunitasId/members/:membershipId/reset-password')
  resetMemberPassword(
    @Param('komunitasId') komunitasId: string,
    @Param('membershipId') membershipId: string,
    @CurrentUser() user: AuthUser
  ) {
    return this.komunitasService.resetMemberPassword(komunitasId, membershipId, user);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Delete(':komunitasId/members/:membershipId')
  removeMember(
    @Param('komunitasId') komunitasId: string,
    @Param('membershipId') membershipId: string,
    @Body() dto: RemoveMemberDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.komunitasService.removeMember(komunitasId, membershipId, user, dto.reason);
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':komunitasId/membership/mine')
  leaveKomunitas(@Param('komunitasId') komunitasId: string, @CurrentUser() user: AuthUser) {
    return this.komunitasService.leaveKomunitas(komunitasId, user);
  }

  @UseGuards(JwtAuthGuard)
  @Delete(':komunitasId/join-requests/mine')
  withdrawJoinRequest(@Param('komunitasId') komunitasId: string, @CurrentUser() user: AuthUser) {
    return this.komunitasService.withdrawJoinRequest(komunitasId, user.id);
  }

  @UseGuards(JwtAuthGuard)
  @Post(':komunitasId/join-requests')
  requestJoin(@Param('komunitasId') komunitasId: string, @CurrentUser() user: AuthUser, @Body() dto: RequestJoinDto) {
    return this.komunitasService.requestJoin(komunitasId, user.id, dto?.rtRw);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Get(':komunitasId/join-requests')
  listJoinRequests(@Param('komunitasId') komunitasId: string, @Query('status') status?: 'PENDING' | 'APPROVED' | 'REJECTED') {
    return this.komunitasService.listJoinRequests(komunitasId, status);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Patch(':komunitasId/join-requests/:requestId')
  resolveJoinRequest(
    @Param('komunitasId') komunitasId: string,
    @Param('requestId') requestId: string,
    @Body() dto: ResolveJoinRequestDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.komunitasService.resolveJoinRequest(komunitasId, requestId, dto, user.id);
  }

  // Pengurus tahap 4: hanya staf komunitas itu (dan admin global dalam wilayahnya); sebelumnya terbuka untuk semua pengguna masuk.
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Get(':komunitasId/monthly-summary')
  monthlySummary(@Param('komunitasId') id: string) {
    return this.komunitasService.monthlySummary(id);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/achievements')
  achievements(@Param('id') id: string) {
    return this.komunitasService.achievements(id);
  }

  @UseGuards(JwtAuthGuard)
  @Get(':id/links')
  listLinks(@Param('id') id: string) {
    return this.komunitasService.listLinks(id);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Post(':komunitasId/links')
  createLink(@Param('komunitasId') komunitasId: string, @Body() dto: CreateLinkDto, @CurrentUser() user: AuthUser) {
    return this.komunitasService.createLink(komunitasId, dto, user.id);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Patch(':komunitasId/links/:linkId')
  updateLink(
    @Param('komunitasId') komunitasId: string,
    @Param('linkId') linkId: string,
    @Body() dto: UpdateLinkDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.komunitasService.updateLink(komunitasId, linkId, dto, user.id);
  }

  // PDF Ilham 6.5 (F1): Rekap sesi timbang komunitas (Petugas baca saja; Pengurus & admin global bisa menandai dicek).
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Get(':komunitasId/weigh-sessions')
  listWeighSessions(
    @Param('komunitasId') komunitasId: string,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @CurrentUser() user: AuthUser
  ) {
    return this.requireWeighSessions().listSessions(komunitasId, { from, to }, user);
  }

  // Frame 45131: statistik setoran yang dicatat pemanggil sendiri (Petugas dan Pengurus). Rentang maks 92 hari.
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Get(':komunitasId/petugas-stats')
  petugasStats(
    @Param('komunitasId') komunitasId: string,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @CurrentUser() user: AuthUser
  ) {
    if (!this.petugasStatsService) throw new Error('PetugasStatsService tidak tersedia');
    return this.petugasStatsService.stats(komunitasId, { from, to }, user);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Get(':komunitasId/weigh-sessions/:date')
  getWeighSessionDetail(@Param('komunitasId') komunitasId: string, @Param('date') date: string, @CurrentUser() user: AuthUser) {
    return this.requireWeighSessions().getSessionDetail(komunitasId, date, user);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Post(':komunitasId/weigh-sessions/:date/check')
  markWeighSessionChecked(@Param('komunitasId') komunitasId: string, @Param('date') date: string, @CurrentUser() user: AuthUser) {
    return this.requireWeighSessions().markChecked(komunitasId, date, user);
  }

  // Total rupiah "di kertas" per sesi (amount bilangan bulat >= 0, atau null untuk menghapus).
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Put(':komunitasId/weigh-sessions/:date/paper-total')
  setWeighSessionPaperTotal(
    @Param('komunitasId') komunitasId: string,
    @Param('date') date: string,
    @Body() dto: SetPaperTotalDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.requireWeighSessions().setPaperTotal(komunitasId, date, dto.amount, user);
  }

  // Pengurus tahap 4: "Dihitung oleh" per sesi (PENGURUS saja). Kandidat: GET members (Petugas/Pengurus ACTIVE).
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Put(':komunitasId/weigh-sessions/:date/counted-by')
  setWeighSessionCountedBy(
    @Param('komunitasId') komunitasId: string,
    @Param('date') date: string,
    @Body() dto: SetCountedByDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.requireWeighSessions().setCountedBy(komunitasId, date, dto.membershipId, user);
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Delete(':komunitasId/weigh-sessions/:date/check')
  unmarkWeighSessionChecked(@Param('komunitasId') komunitasId: string, @Param('date') date: string, @CurrentUser() user: AuthUser) {
    return this.requireWeighSessions().unmarkChecked(komunitasId, date, user);
  }

  // Rekap 1.0: agregat per komunitas (KPI, tren, per jenis, per petugas) hanya dari setoran terverifikasi. Hanya baca.
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Get(':komunitasId/rekap')
  rekap(
    @Param('komunitasId') komunitasId: string,
    @Query('dari') dari?: string,
    @Query('sampai') sampai?: string,
    @Query('granularitas') granularitas?: string
  ) {
    return this.requireRekap().rekap(komunitasId, { dari, sampai, granularitas });
  }

  // Monitoring 1.0 (O1): nasabah aktif = anggota ACTIVE dengan setoran terverifikasi dalam 30 hari (asumsi, BUTUH KEPUTUSAN).
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Get(':komunitasId/nasabah-aktif')
  nasabahAktif(@Param('komunitasId') komunitasId: string) {
    return this.requireRekap().nasabahAktif(komunitasId);
  }

  // Pengurus tahap 1 (10 Des): antrean gabungan (setoran, pencairan, bergabung, koreksi). Hanya baca; Petugas hanya bagian setoran.
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Get(':komunitasId/antrean')
  antrean(
    @Param('komunitasId') komunitasId: string,
    @Query('kind') kind: string | undefined,
    @Query('limit') limit: string | undefined,
    @CurrentUser() user: AuthUser
  ) {
    if (!this.antreanService) throw new Error('AntreanService tidak tersedia');
    return this.antreanService.get(komunitasId, { kind, limit: limit ? Number(limit) : undefined }, user);
  }

  // Anomali (Pengurus tahap 5, keputusan No. 16): enam aturan dihitung langsung dari data + penanda "sudah ditinjau".
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Get(':komunitasId/anomalies')
  anomalies(
    @Param('komunitasId') komunitasId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('kind') kind?: string,
    @Query('status') status?: string
  ) {
    if (!this.anomaliService) throw new Error('AnomaliService tidak tersedia');
    return this.anomaliService.list(komunitasId, { from, to, kind, status });
  }

  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Post(':komunitasId/anomalies/review')
  reviewAnomaly(@Param('komunitasId') komunitasId: string, @Body() dto: ReviewAnomalyDto, @CurrentUser() user: AuthUser) {
    if (!this.anomaliService) throw new Error('AnomaliService tidak tersedia');
    return this.anomaliService.markReviewed(komunitasId, user.id, dto, !!user.globalRole);
  }

  // Batal tandai: kind dan refId lewat body ATAU query (?kind=&refId=).
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Delete(':komunitasId/anomalies/review')
  unreviewAnomaly(
    @Param('komunitasId') komunitasId: string,
    @Body() body: { kind?: string; refId?: string } | undefined,
    @Query('kind') kind: string | undefined,
    @Query('refId') refId: string | undefined,
    @CurrentUser() user: AuthUser
  ) {
    if (!this.anomaliService) throw new Error('AnomaliService tidak tersedia');
    return this.anomaliService.unmarkReviewed(
      komunitasId,
      user.id,
      { kind: kind ?? body?.kind, refId: refId ?? body?.refId },
      !!user.globalRole
    );
  }

  // Monitoring (Pengurus tahap 5, keputusan No. 17): tabungan beredar, setoran vs penarikan per bulan, komposisi per jenis. Maks 12 bulan.
  @UseGuards(JwtAuthGuard, KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Get(':komunitasId/monitoring')
  monitoring(@Param('komunitasId') komunitasId: string, @Query('from') from?: string, @Query('to') to?: string) {
    if (!this.monitoringService) throw new Error('MonitoringService tidak tersedia');
    return this.monitoringService.get(komunitasId, { from, to });
  }
}
