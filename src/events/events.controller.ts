import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { PerluStaf, PerluStafGuard } from '../common/guards/perlu-staf.guard';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { parseExportFormat, sendExportFile } from '../common/export-file';
import { EventAdminReasonDto } from './dto/admin-reason.dto';
import { CancelEventDto } from './dto/cancel-event.dto';
import { CreateEventDto } from './dto/create-event.dto';
import { ListEventsQueryDto } from './dto/list-events-query.dto';
import { RegisterEventDto } from './dto/register-event.dto';
import { SetParticipantQualificationDto } from './dto/set-participant-qualification.dto';
import { UpdateEventDto } from './dto/update-event.dto';
import { EventsService } from './events.service';

@UseGuards(JwtAuthGuard)
@Controller('events')
export class EventsController {
  constructor(private readonly eventsService: EventsService) {}

  @Get()
  list(@Query() query: ListEventsQueryDto, @CurrentUser() user: AuthUser) {
    return this.eventsService.list(query, user);
  }

  // Detail event untuk anggota: tanpa daftar peserta; memuat status daftar/hadir saya, kursi tersisa, lencana lingkup.
  @Get(':id/detail')
  detail(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.eventsService.detail(id, user);
  }

  // B28 + keputusan tim No. 37: admin global melihat semua peserta; pengurus komunitas hanya melihat peserta dari komunitasnya
  // sendiri agar dapat mencentang peserta yang memenuhi syarat penerima poin.
  @Get(':id')
  findOne(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.eventsService.findOne(id, user);
  }

  // Lingkup ditegakkan di service: event global hanya Admin, event komunitas Pengurus komunitas itu (atau Admin sewilayah).
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola event' })
  @Post()
  create(@Body() dto: CreateEventDto, @CurrentUser() user: AuthUser) {
    return this.eventsService.create(dto, user.id, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola event' })
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateEventDto, @CurrentUser() user: AuthUser) {
    return this.eventsService.update(id, dto, user.id, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola event' })
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto?: EventAdminReasonDto, @Query('reason') reasonQuery?: string) {
    return this.eventsService.remove(id, user.id, user, dto?.reason ?? reasonQuery);
  }

  // Batalkan event (alasan wajib): Pengurus komunitas event itu atau Admin sesuai lingkup; ditegakkan di service.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola event' })
  @Post(':id/cancel')
  cancel(@Param('id') id: string, @Body() dto: CancelEventDto, @CurrentUser() user: AuthUser) {
    return this.eventsService.cancel(id, dto.reason, user);
  }

  @Post(':id/register')
  register(@Param('id') id: string, @Body() dto: RegisterEventDto, @CurrentUser() user: AuthUser) {
    return this.eventsService.register(id, dto, user);
  }

  @Delete(':id/register')
  unregister(@Param('id') id: string, @Body() dto: RegisterEventDto, @CurrentUser() user: AuthUser) {
    return this.eventsService.unregister(id, dto, user);
  }

  // Keputusan tim No. 37: pengurus komunitas peserta atau admin global menandai peserta memenuhi syarat poin event.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat mengelola event' })
  @Patch(':id/participants/:participantId/qualification')
  setParticipantQualification(
    @Param('id') id: string,
    @Param('participantId') participantId: string,
    @Body() dto: SetParticipantQualificationDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.eventsService.setParticipantQualification(id, participantId, dto.qualified, user);
  }

  // Bagikan poin ke peserta yang dicentang hadir (sekali per event). Admin sesuai wilayah, atau Pengurus komunitas event yang dibuat
  // Pengurus; ditegakkan di service (anggota/Petugas/Pengurus komunitas lain 403).
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus atau Admin yang dapat membagikan poin event' })
  @Post(':id/award-points')
  awardPoints(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto?: EventAdminReasonDto) {
    return this.eventsService.awardPoints(id, user.id, user, dto?.reason);
  }

  // Admin A4: pratinjau pembagian poin (penerima + total poin), tanpa mengubah data.
  @Get(':id/award-preview')
  awardPreview(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.eventsService.awardPreview(id, user);
  }

  // Admin A4-D7: ekspor peserta event (csv|xlsx|pdf). Didaftarkan sebelum `:id` agar tidak tertangkap rute detail.
  @Get(':id/participants/export')
  async exportParticipants(
    @Param('id') id: string,
    @Query('format') format: string | undefined,
    @CurrentUser() user: AuthUser,
    @Res() res: Response
  ) {
    const file = await this.eventsService.exportParticipants(id, user, parseExportFormat(format));
    sendExportFile(res, file);
  }
}
