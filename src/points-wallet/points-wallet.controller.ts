import { BadRequestException, Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PointsWalletService } from './points-wallet.service';

@Controller('points-wallet')
@UseGuards(JwtAuthGuard)
export class PointsWalletController {
  constructor(private readonly pointsWalletService: PointsWalletService) {}

  @Get(':membershipId/balance')
  async getBalance(@Param('membershipId') membershipId: string, @CurrentUser() user: AuthUser) {
    await this.pointsWalletService.assertAccess(user, membershipId);
    return this.pointsWalletService.getBalance(membershipId);
  }

  @Get(':membershipId/ledger')
  async getLedger(
    @Param('membershipId') membershipId: string,
    @CurrentUser() user: AuthUser,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string
  ) {
    // B08/C20: page=0 atau bukan angka dulu menghasilkan 500 (skip negatif). Batas pageSize sama dengan daftar lain (500).
    const pageNum = page ? Number(page) : 1;
    const sizeNum = pageSize ? Number(pageSize) : 20;
    if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > 100_000)
      throw new BadRequestException('Halaman harus bilangan bulat 1 sampai 100000');
    if (!Number.isInteger(sizeNum) || sizeNum < 1 || sizeNum > 500) throw new BadRequestException('Ukuran halaman harus 1 sampai 500');
    await this.pointsWalletService.assertAccess(user, membershipId);
    return this.pointsWalletService.getLedger(membershipId, pageNum, sizeNum);
  }
}
