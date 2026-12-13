import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AnggotaBoardScope, LeaderboardService } from './leaderboard.service';

/** Leaderboards are visible to every authenticated user regardless of role. */
@Controller('leaderboard')
@UseGuards(JwtAuthGuard)
export class LeaderboardController {
  constructor(private readonly leaderboardService: LeaderboardService) {}

  @Get('komunitas')
  komunitas(
    @CurrentUser() user: AuthUser,
    @Query('limit') limit?: string,
    @Query('page') page?: string,
    // `urut=poin`: urut menurut poin sepanjang waktu (PWA Anggota 1.0). Tanpa parameter: urut berat setoran (perilaku lama, dipakai Admin).
    @Query('urut') urut?: string
  ) {
    return this.leaderboardService.getKomunitasBoard(
      user,
      limit ? Number(limit) : undefined,
      page ? Number(page) : undefined,
      urut === 'poin' ? 'poin' : 'berat'
    );
  }

  @Get('anggota')
  anggota(
    @CurrentUser() user: AuthUser,
    @Query('scope') scope?: string,
    @Query('komunitasId') komunitasId?: string,
    @Query('limit') limit?: string,
    @Query('page') page?: string,
    // Admin A3: period=bulan|tahun|all_time (bawaan), search (nama anggota/komunitas), urut=poin (komunitas Rupiah-saja dikecualikan).
    @Query('period') period?: string,
    @Query('search') search?: string,
    @Query('urut') urut?: string
  ) {
    const normalizedScope: AnggotaBoardScope = scope === 'komunitas' ? 'komunitas' : 'global';
    return this.leaderboardService.getAnggotaBoard(
      user,
      normalizedScope,
      komunitasId,
      limit ? Number(limit) : undefined,
      page ? Number(page) : undefined,
      {
        period: period === 'bulan' || period === 'tahun' ? period : 'all_time',
        search: search || undefined,
        urut: urut === 'poin' ? 'poin' : 'berat'
      }
    );
  }

  @Get('anggota/:membershipId/profile')
  anggotaProfile(@CurrentUser() user: AuthUser, @Param('membershipId') membershipId: string) {
    return this.leaderboardService.getAnggotaProfile(user, membershipId);
  }
}
