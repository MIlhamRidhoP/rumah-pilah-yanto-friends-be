import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { CreateWithdrawalDto } from './dto/create-withdrawal.dto';
import { CreateWithdrawalRequestDto } from './dto/create-withdrawal-request.dto';
import { LedgerQueryDto } from './dto/ledger-query.dto';
import { ListWithdrawalRequestsQueryDto } from './dto/list-withdrawal-requests-query.dto';
import { PerluStaf, PerluStafGuard } from '../common/guards/perlu-staf.guard';
import { ResolveWithdrawalRequestDto } from './dto/resolve-withdrawal-request.dto';
import { SavingsService } from './savings.service';

@Controller('savings')
@UseGuards(JwtAuthGuard)
export class SavingsController {
  constructor(private readonly savings: SavingsService) {}

  // Keputusan tim No. 4: beri tahu aplikasi apakah sakelar Tabungan Rupiah (SAVINGS_LEDGER_WRITE) aktif.
  @Get('config')
  getConfig() {
    return { ledgerWriteEnabled: this.savings.isWriteEnabled() };
  }

  // Keputusan tim No. 1: rute spesifik didaftarkan sebelum ':membershipId'.
  @Get('komunitas/:komunitasId/withdrawal-requests')
  listKomunitasWithdrawalRequests(
    @Param('komunitasId') komunitasId: string,
    @CurrentUser() user: AuthUser,
    @Query() query: ListWithdrawalRequestsQueryDto
  ) {
    return this.savings.listKomunitasWithdrawalRequests(user, komunitasId, query.status);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: false, pesan: 'Pencairan diproses oleh Pengurus komunitas' })
  @Patch('withdrawal-requests/:requestId/resolve')
  resolveWithdrawalRequest(@Param('requestId') requestId: string, @CurrentUser() user: AuthUser, @Body() dto: ResolveWithdrawalRequestDto) {
    return this.savings.resolveWithdrawalRequest(user, requestId, dto);
  }

  @Delete('withdrawal-requests/:requestId')
  cancelWithdrawalRequest(@Param('requestId') requestId: string, @CurrentUser() user: AuthUser) {
    return this.savings.cancelWithdrawalRequest(user, requestId);
  }

  @Get(':membershipId/balance')
  async getBalance(@Param('membershipId') membershipId: string, @CurrentUser() user: AuthUser) {
    await this.savings.assertAccess(user, membershipId);
    return this.savings.getBalance(membershipId);
  }

  @Get(':membershipId/ledger')
  async getLedger(@Param('membershipId') membershipId: string, @CurrentUser() user: AuthUser, @Query() query: LedgerQueryDto) {
    await this.savings.assertAccess(user, membershipId);
    return this.savings.getLedger(membershipId, query.page ?? 1, query.pageSize ?? 20);
  }

  @Get(':membershipId/withdrawal-requests')
  async listMemberWithdrawalRequests(@Param('membershipId') membershipId: string, @CurrentUser() user: AuthUser) {
    await this.savings.assertAccess(user, membershipId);
    return this.savings.listMemberWithdrawalRequests(membershipId);
  }

  @Post(':membershipId/withdrawal-requests')
  createWithdrawalRequest(
    @Param('membershipId') membershipId: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateWithdrawalRequestDto
  ) {
    return this.savings.createWithdrawalRequest(user, membershipId, dto);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: false, pesan: 'Penarikan saldo dicatat oleh Pengurus komunitas' })
  @Post(':membershipId/withdrawals')
  async withdraw(@Param('membershipId') membershipId: string, @CurrentUser() user: AuthUser, @Body() dto: CreateWithdrawalDto) {
    return this.savings.withdraw(user, membershipId, dto);
  }
}
