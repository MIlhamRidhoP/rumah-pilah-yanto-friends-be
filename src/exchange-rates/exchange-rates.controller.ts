import { Body, Controller, Get, Param, Put, UseGuards } from '@nestjs/common';
import { KomunitasRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { KomunitasRoles } from '../common/decorators/komunitas-role.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { KomunitasBacaGuard } from '../common/guards/komunitas-baca.guard';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { SetExchangeRateDto } from './dto/set-exchange-rate.dto';
import { ExchangeRatesService } from './exchange-rates.service';

@Controller('komunitas/:komunitasId/exchange-rates')
@UseGuards(JwtAuthGuard)
export class ExchangeRatesController {
  constructor(private readonly exchangeRates: ExchangeRatesService) {}

  // N-6: hanya anggota (aktif/nonaktif), staf komunitas ini, dan Admin sewilayah.
  @UseGuards(KomunitasBacaGuard)
  @Get()
  list(@Param('komunitasId') komunitasId: string) {
    return this.exchangeRates.list(komunitasId);
  }

  // Usulan kurs dari rata-rata setoran; hanya Pengurus/Petugas komunitas ini (atau admin global sewilayah).
  // Harus dideklarasikan sebelum rute ':month' agar 'suggestion' tidak dianggap bulan.
  @UseGuards(KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  @Get('suggestion')
  suggestion(@Param('komunitasId') komunitasId: string) {
    return this.exchangeRates.suggestion(komunitasId);
  }

  // Pengurus of this komunitas (or a global admin) sets the month's rate.
  @UseGuards(KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Put(':month')
  set(
    @Param('komunitasId') komunitasId: string,
    @Param('month') month: string,
    @Body() dto: SetExchangeRateDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.exchangeRates.set(komunitasId, month, dto.rupiahPerPoint, user.id, dto.pointRatePercent, user, dto.reason);
  }
}
