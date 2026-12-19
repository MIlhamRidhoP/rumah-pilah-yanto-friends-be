import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { KomunitasRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { KomunitasRoles } from '../common/decorators/komunitas-role.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PerluStaf, PerluStafGuard } from '../common/guards/perlu-staf.guard';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { CorrectionRequestsService } from './correction-requests.service';
import { CreateCorrectionRequestDto } from './dto/create-correction-request.dto';
import { ApproveCorrectionRequestDto, RejectCorrectionRequestDto } from './dto/decision-note.dto';
import { QueryCorrectionRequestsDto } from './dto/query-correction-requests.dto';

/** Koreksi bertingkat: Petugas mengajukan koreksi setoran VERIFIED, Pengurus memutuskan. Hak akses per pengajuan diperiksa di service. */
@Controller()
@UseGuards(JwtAuthGuard)
export class CorrectionRequestsController {
  constructor(private readonly service: CorrectionRequestsService) {}

  @Post('waste-transactions/:id/correction-requests')
  create(@Param('id') id: string, @Body() dto: CreateCorrectionRequestDto, @CurrentUser() user: AuthUser) {
    return this.service.create(id, dto, user);
  }

  @Get('komunitas/:komunitasId/correction-requests')
  @UseGuards(KomunitasRoleGuard)
  @KomunitasRoles(KomunitasRole.PENGURUS, KomunitasRole.PETUGAS)
  list(@Param('komunitasId') komunitasId: string, @Query() query: QueryCorrectionRequestsDto, @CurrentUser() user: AuthUser) {
    return this.service.list(komunitasId, query, user);
  }

  @Get('correction-requests/:id')
  findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.service.findOne(id, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus yang dapat memutuskan pengajuan koreksi' })
  @Post('correction-requests/:id/approve')
  approve(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto?: ApproveCorrectionRequestDto) {
    return this.service.approve(id, user, dto?.reason);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus yang dapat memutuskan pengajuan koreksi' })
  @Post('correction-requests/:id/reject')
  reject(@Param('id') id: string, @Body() dto: RejectCorrectionRequestDto, @CurrentUser() user: AuthUser) {
    return this.service.reject(id, dto, user);
  }

  @Post('correction-requests/:id/cancel')
  cancel(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.service.cancel(id, user);
  }
}
