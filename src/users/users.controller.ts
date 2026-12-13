import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  Res,
  UseGuards
} from '@nestjs/common';
import type { Response } from 'express';
import { AuthUser, GlobalRole } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { adminReason } from '../common/admin-ubah-data';
import { parseExportFormat, sendExportFile } from '../common/export-file';
import { BulkUserStatusDto } from './dto/bulk-status.dto';
import { CreateCommunityAccountDto } from './dto/create-community-account.dto';
import { KomunitasService } from '../komunitas/komunitas.service';
import { AssignGlobalRoleDto } from './dto/assign-global-role.dto';
import { CreateAdminUserDto } from './dto/create-admin-user.dto';
import { DeleteUserDto } from './dto/delete-user.dto';
import { ListUsersQueryDto } from './dto/list-users-query.dto';
import { ResetUserPasswordDto } from './dto/reset-user-password.dto';
import { SetUserMembershipDto } from './dto/set-user-membership.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateUserStatusDto } from './dto/update-user-status.dto';
import { UsersService } from './users.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
@Controller('users')
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly komunitasService: KomunitasService
  ) {}

  @Get()
  list(@Query() query: ListUsersQueryDto, @CurrentUser() actor: AuthUser) {
    return this.usersService.list(query, actor.id);
  }

  /** C14: ekspor CSV pengguna (lengkap, tercatat di AuditLog). Didaftarkan sebelum rute ber-parameter. */
  @Get('export')
  async exportAll(
    @Query() query: ListUsersQueryDto,
    @CurrentUser() actor: AuthUser,
    @Res() res: Response,
    @Query('format') formatRaw?: string
  ) {
    // Tanpa `format`: JSON lama (FE membangun CSV sendiri), dibungkus envelope manual karena @Res() melewati interceptor.
    if (formatRaw === undefined || formatRaw === '') {
      const data = await this.usersService.exportAll(query, actor.id);
      res.json({ success: true, message: 'OK', data });
      return;
    }
    // Admin A2 (butir 9): csv|xlsx|pdf sebagai berkas mentah; maksimal 10.000 baris (X-Export-Truncated).
    const file = await this.usersService.exportFile(query, actor.id, parseExportFormat(formatRaw));
    sendExportFile(res, file);
  }

  /** Admin A2 (butir 7, A2-D5): buat akun komunitas dengan sandi awal (wajib ganti sandi); kuota staf dihormati. Sebelum rute ber-parameter. */
  @Post('community-account')
  createCommunityAccount(@Body() dto: CreateCommunityAccountDto, @CurrentUser() actor: AuthUser) {
    return this.komunitasService.createCommunityAccount(dto, actor);
  }

  /** Admin A2-D6: aktif/nonaktif/suspend banyak akun (maks. 100); akun admin dan diri sendiri dilewati. Alasan wajib 5..300. */
  @Post('bulk-status')
  bulkStatus(@Body() dto: BulkUserStatusDto, @CurrentUser() actor: AuthUser) {
    return this.usersService.bulkUpdateStatus(dto.userIds, dto.status, dto.reason, actor.id);
  }

  @Get('stats')
  stats(@CurrentUser() actor: AuthUser) {
    return this.usersService.stats(actor.id);
  }

  /** Keputusan tim No. 53: daftar akun terhapus yang masih bisa dipulihkan dalam 30 hari (khusus Super Admin). */
  @Get('deleted')
  listRecoverableDeleted(@CurrentUser() actor: AuthUser) {
    return this.usersService.listRecoverableDeleted(actor.id);
  }

  /** Keputusan tim No. 53: pulihkan akun terhapus dalam 30 hari sebelum dianonimkan permanen (khusus Super Admin). */
  @Post(':id/restore')
  restore(@Param('id') id: string, @CurrentUser() actor: AuthUser) {
    return this.usersService.restoreUser(id, actor.id);
  }

  @Patch(':id/status')
  updateStatus(@Param('id') id: string, @Body() dto: UpdateUserStatusDto, @CurrentUser() actor: AuthUser) {
    // Admin A2 (D2): alasan wajib 5..300, dicatat di audit dan diberitahukan ke Pengurus komunitas akun itu.
    const reason = adminReason(actor, dto.reason) ?? undefined;
    return this.usersService.updateStatus(id, dto.status, actor.id, reason);
  }

  /** Admin edit of a user's core profile — name, login email, phone. */
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateUserDto, @CurrentUser() actor: AuthUser) {
    return this.usersService.updateUser(id, actor.id, dto);
  }

  /** Admin sets a user's password directly (no email round-trip). Ends their sessions. */
  @Patch(':id/password')
  resetPassword(@Param('id') id: string, @Body() dto: ResetUserPasswordDto, @CurrentUser() actor: AuthUser) {
    return this.usersService.resetPassword(id, actor.id, dto.password);
  }

  /**
   * Admin edit of a user's komunitas placement + role. Delegates the membership
   * reconciliation to KomunitasService (it owns that table), then returns the refreshed
   * user summary so the console can update in place.
   */
  @Patch(':id/membership')
  async updateMembership(@Param('id') id: string, @Body() dto: SetUserMembershipDto, @CurrentUser() actor: AuthUser) {
    // Butir 8: Admin Wilayah hanya boleh menempatkan ulang pengguna yang sudah punya keanggotaan di wilayahnya
    // (komunitas tujuan sudah dicek wilayahnya di setUserMembership).
    await this.usersService.assertUserInActorRegion(id, actor.id);
    // Admin A2 (D2): alasan wajib 5..300 (jejak audit + notifikasi Pengurus komunitas asal dan tujuan).
    const reason = adminReason(actor, dto.reason) ?? undefined;
    await this.komunitasService.setUserMembership(id, dto.komunitasId?.trim() || null, dto.role ?? null, actor.id, reason);
    return this.usersService.getSummary(id, actor.id);
  }

  /**
   * Admin "hapus pengguna" — soft delete for a mistakenly created / mistyped account.
   * Mirrors AuthService.deleteAccount (the self-service path) but is actor-authorised
   * instead of password-gated, with admin guardrails in the service.
   */
  @Delete(':id')
  remove(@Param('id') id: string, @Body() dto: DeleteUserDto, @CurrentUser() actor: AuthUser) {
    // Admin A2 (D2): alasan wajib 5..300 (sebelumnya opsional); Pengurus komunitas akun itu diberi tahu.
    return this.usersService.deleteUser(id, actor.id, adminReason(actor, dto.reason) ?? undefined);
  }

  // Reading the admin team (GET /users with roleFilter=ADMIN) is open to any global admin so
  // an Admin Wilayah can see who else has access. Mutating it — creating an account,
  // granting/promoting a role, or revoking access — is Super Admin-only, enforced in the
  // service via UsersService.isSuperAdmin (the designated SUPER_ADMIN_EMAIL account counts
  // as Super Admin even though it only holds the REGIONAL_ADMIN role). The controller-level
  // @Roles(SUPER_ADMIN, REGIONAL_ADMIN) can't do this gate on its own: the platform Super
  // Admin is identified by email, not by holding the SUPER_ADMIN role.
  @Post()
  createAdmin(@Body() dto: CreateAdminUserDto, @CurrentUser() actor: AuthUser) {
    return this.usersService.createAdmin(dto, actor.id);
  }

  @Get('by-email/:email')
  async findByEmail(@Param('email') email: string, @CurrentUser() actor: AuthUser) {
    const user = await this.usersService.findByEmail(email, actor.id);
    if (!user) throw new NotFoundException('Pengguna dengan email tersebut tidak ditemukan');
    return user;
  }

  @Post(':id/global-role')
  assignGlobalRole(@Param('id') id: string, @Body() dto: AssignGlobalRoleDto, @CurrentUser() actor: AuthUser) {
    return this.usersService.assignGlobalRole(id, dto.role, actor.id, dto.regionScope);
  }

  @Delete(':id/global-role/:role')
  revokeGlobalRole(@Param('id') id: string, @Param('role') role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', @CurrentUser() actor: AuthUser) {
    // C20: peran di luar daftar (mis. /global-role/FOO) = 400, bukan 500 dari Prisma.
    if (role !== 'SUPER_ADMIN' && role !== 'REGIONAL_ADMIN') throw new BadRequestException('Peran admin tidak dikenal');
    return this.usersService.revokeGlobalRole(id, role, actor.id);
  }
}
