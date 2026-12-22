import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { PerluStaf, PerluStafGuard } from '../common/guards/perlu-staf.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { parseExportFormat, sendExportFile } from '../common/export-file';
import { BulkRewardActiveDto } from './dto/bulk-reward-active.dto';
import { RemoveRewardDto } from './dto/remove-reward.dto';
import { CancelRedemptionDto } from './dto/cancel-redemption.dto';
import { CreateRewardDto } from './dto/create-reward.dto';
import { FulfillRedemptionDto } from './dto/fulfill-redemption.dto';
import { QueryManageRedemptionsDto } from './dto/query-manage-redemptions.dto';
import { QueryRewardsDto } from './dto/query-rewards.dto';
import { RedeemRewardDto } from './dto/redeem-reward.dto';
import { UpdateRewardDto } from './dto/update-reward.dto';
import { RewardsService } from './rewards.service';

@Controller('rewards')
@UseGuards(JwtAuthGuard)
export class RewardsController {
  constructor(private readonly rewardsService: RewardsService) {}

  @Get()
  findMany(@Query() query: QueryRewardsDto, @CurrentUser() user: AuthUser) {
    return this.rewardsService.findMany(query.category, query.includeUnavailable ?? false, user, query.komunitasId);
  }

  @Get('redemptions/manage')
  findManagedRedemptions(@Query() query: QueryManageRedemptionsDto, @CurrentUser() user: AuthUser) {
    return this.rewardsService.findManagedRedemptions(query, user);
  }

  /** Admin A4-D7: ekspor riwayat penukaran (csv|xlsx|pdf, maks. 10.000 baris). Sebelum rute ber-parameter. */
  @Get('redemptions/export')
  async exportRedemptions(@Query() query: QueryManageRedemptionsDto, @CurrentUser() user: AuthUser, @Res() res: Response) {
    const file = await this.rewardsService.exportRedemptions(query, user, parseExportFormat(query.format));
    sendExportFile(res, file);
  }

  @Get('redemptions')
  findRedemptions(
    @Query('membershipId') membershipId: string,
    @CurrentUser() user: AuthUser,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string
  ) {
    return this.rewardsService.findRedemptions(membershipId, user, page ? Number(page) : 1, pageSize ? Number(pageSize) : 20);
  }

  // Staf memverifikasi kode penukaran yang ditunjukkan anggota (baca saja; menandai diambil lewat `fulfill`).
  @Get('redemptions/by-code/:code')
  findRedemptionByCode(@Param('code') code: string, @CurrentUser() user: AuthUser) {
    return this.rewardsService.findRedemptionByCode(code, user);
  }

  @Get('redemptions/:id')
  findRedemption(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.rewardsService.findRedemption(id, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PETUGAS', 'PENGURUS'], admin: true, pesan: 'Hanya petugas komunitas atau admin yang dapat menyerahkan hadiah' })
  @Post('redemptions/:id/fulfill')
  fulfillRedemption(@Param('id') id: string, @Body() dto: FulfillRedemptionDto, @CurrentUser() user: AuthUser) {
    return this.rewardsService.fulfillRedemption(id, dto, user);
  }

  @Post('redemptions/:id/cancel')
  cancelRedemption(@Param('id') id: string, @Body() dto: CancelRedemptionDto, @CurrentUser() user: AuthUser) {
    return this.rewardsService.cancelRedemption(id, dto, user);
  }

  // Lingkup ditegakkan di service: hadiah global hanya Admin, hadiah komunitas Pengurus komunitas itu (atau Admin sewilayah).
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola hadiah' })
  @Post()
  create(@Body() dto: CreateRewardDto, @CurrentUser() user: AuthUser) {
    return this.rewardsService.create(dto, user.id, user);
  }

  /** Admin A4-D5: aktif/nonaktif massal (maks. 100). Didaftarkan sebelum `:id`. */
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola hadiah' })
  @Patch('bulk-active')
  bulkActive(@Body() dto: BulkRewardActiveDto, @CurrentUser() user: AuthUser) {
    return this.rewardsService.bulkActive(dto, user);
  }

  @Get(':id')
  findVisible(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.rewardsService.findVisible(id, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola hadiah' })
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateRewardDto, @CurrentUser() user: AuthUser) {
    return this.rewardsService.update(id, dto, user.id, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola hadiah' })
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto?: RemoveRewardDto, @Query('reason') reasonQuery?: string) {
    return this.rewardsService.remove(id, user.id, user, dto?.reason ?? reasonQuery);
  }

  @Post(':id/redeem')
  redeem(@Param('id') id: string, @Body() dto: RedeemRewardDto, @CurrentUser() user: AuthUser) {
    return this.rewardsService.redeem(id, dto.membershipId, user, dto.clientRequestId);
  }
}
