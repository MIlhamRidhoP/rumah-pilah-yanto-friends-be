import { Body, Controller, Get, Post, Query, UseGuards } from '@nestjs/common';
import { KomunitasRole, type AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { KomunitasRoles } from '../common/decorators/komunitas-role.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { ScanQrDto } from './dto/scan-qr.dto';
import { QrService } from './qr.service';

@UseGuards(JwtAuthGuard)
@Controller('qr')
export class QrController {
  constructor(private readonly qrService: QrService) {}

  @Get('me')
  getMyQr(@CurrentUser() user: AuthUser, @Query('komunitasId') komunitasId?: string) {
    return this.qrService.getMyQr(user, komunitasId);
  }

  // PENGURUS records deposits too (see waste-transactions create), so they can look up a
  // member code from a QR scan as well.
  @UseGuards(KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Post('scan')
  scan(@Body() dto: ScanQrDto) {
    return this.qrService.scan(dto.code, dto.komunitasId);
  }
}
