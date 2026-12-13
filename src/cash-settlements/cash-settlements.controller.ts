import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { KomunitasRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { KomunitasRoles } from '../common/decorators/komunitas-role.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { CashSettlementsService } from './cash-settlements.service';
import { CancelSettlementDto, ConfirmSettlementDto, ListSettlementsQueryDto, PreviewSettlementDto } from './dto/settlement.dto';

@Controller('komunitas/:komunitasId/cash-settlements')
@UseGuards(JwtAuthGuard, KomunitasRoleGuard)
export class CashSettlementsController {
  constructor(private readonly settlements: CashSettlementsService) {}

  // Verified deposits not yet settled with the bank sampah.
  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Get('eligible')
  eligible(@Param('komunitasId') komunitasId: string, @CurrentUser() user: AuthUser) {
    return this.settlements.eligible(komunitasId, user);
  }

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Post('preview')
  preview(@Param('komunitasId') komunitasId: string, @Body() dto: PreviewSettlementDto, @CurrentUser() user: AuthUser) {
    return this.settlements.preview(komunitasId, dto, user);
  }

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Post()
  confirm(@Param('komunitasId') komunitasId: string, @Body() dto: ConfirmSettlementDto, @CurrentUser() user: AuthUser) {
    return this.settlements.confirm(komunitasId, dto, user);
  }

  // Keputusan tim No. 81: petugas dan pengurus boleh melihat riwayat setoran bank sampah; pembatalan tetap hanya pengurus.
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Get()
  list(@Param('komunitasId') komunitasId: string, @Query() query: ListSettlementsQueryDto) {
    // Tanpa limit/cursor: array lama (maks. 100). Dengan salah satunya: { items, nextCursor }.
    if (query.limit === undefined && query.cursor === undefined) return this.settlements.list(komunitasId);
    return this.settlements.listPage(komunitasId, query.cursor, query.limit ?? 20);
  }

  // Daftar tujuan Setoran Bank yang pernah dipakai komunitas ini (unik, terbaru dulu). Rute spesifik sebelum ':id'.
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Get('destinations')
  destinations(@Param('komunitasId') komunitasId: string) {
    return this.settlements.destinations(komunitasId);
  }

  // Satu penyelesaian (bentuk sama dengan item daftar). Rute ':id' setelah rute spesifik agar tidak bentrok.
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Get(':id')
  detail(@Param('komunitasId') komunitasId: string, @Param('id') id: string) {
    return this.settlements.detail(komunitasId, id);
  }

  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Post(':id/cancel')
  cancel(
    @Param('komunitasId') komunitasId: string,
    @Param('id') id: string,
    @Body() dto: CancelSettlementDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.settlements.cancel(komunitasId, id, user, dto.reason);
  }
}
