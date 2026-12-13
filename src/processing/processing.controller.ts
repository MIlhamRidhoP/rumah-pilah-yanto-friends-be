import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { KomunitasRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { KomunitasRoles } from '../common/decorators/komunitas-role.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { CorrectProcessingRecordDto, RemoveProcessingRecordDto } from './dto/correct-processing-record.dto';
import { CreateProcessingRecordDto } from './dto/create-processing-record.dto';
import { CreateProcessingTypeDto } from './dto/create-processing-type.dto';
import { QueryProcessingRecordsDto, QueryProcessingSummaryDto, QueryProcessingTypesDto } from './dto/query-processing.dto';
import { UpdateProcessingTypeDto } from './dto/update-processing-type.dto';
import { ProcessingService } from './processing.service';

@UseGuards(JwtAuthGuard, KomunitasRoleGuard)
@Controller('komunitas/:komunitasId')
export class ProcessingController {
  constructor(private readonly processingService: ProcessingService) {}

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Get('processing-types')
  listTypes(@Param('komunitasId') komunitasId: string, @Query() query: QueryProcessingTypesDto) {
    return this.processingService.listTypes(komunitasId, query);
  }

  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Post('processing-types')
  createType(@Param('komunitasId') komunitasId: string, @Body() dto: CreateProcessingTypeDto, @CurrentUser() user: AuthUser) {
    return this.processingService.createType(komunitasId, dto, user);
  }

  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Patch('processing-types/:id')
  updateType(
    @Param('komunitasId') komunitasId: string,
    @Param('id') id: string,
    @Body() dto: UpdateProcessingTypeDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.processingService.updateType(komunitasId, id, dto, user);
  }

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Post('processing-records')
  createRecord(@Param('komunitasId') komunitasId: string, @Body() dto: CreateProcessingRecordDto, @CurrentUser() user: AuthUser) {
    return this.processingService.createRecord(komunitasId, dto, user);
  }

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Get('processing-records/summary')
  summary(@Param('komunitasId') komunitasId: string, @Query() query: QueryProcessingSummaryDto) {
    return this.processingService.summary(komunitasId, query);
  }

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Get('processing-records')
  listRecords(@Param('komunitasId') komunitasId: string, @Query() query: QueryProcessingRecordsDto, @CurrentUser() user: AuthUser) {
    return this.processingService.listRecords(komunitasId, query, user);
  }

  // Pengurus tahap 6: koreksi qty/jenis/tanggal/catatan dengan alasan wajib. Petugas hanya catatan sendiri <= 1 hari; Pengurus siapa pun dalam batas koreksi.
  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Patch('processing-records/:id')
  correctRecord(
    @Param('komunitasId') komunitasId: string,
    @Param('id') id: string,
    @Body() dto: CorrectProcessingRecordDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.processingService.correctRecord(komunitasId, id, dto, user);
  }

  @KomunitasRoles(KomunitasRole.PETUGAS, KomunitasRole.PENGURUS)
  @Get('processing-records/:id/corrections')
  listCorrections(@Param('komunitasId') komunitasId: string, @Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.processingService.listCorrections(komunitasId, id, user);
  }

  // Alasan wajib di badan permintaan ({ reason }).
  @KomunitasRoles(KomunitasRole.PENGURUS)
  @Delete('processing-records/:id')
  removeRecord(
    @Param('komunitasId') komunitasId: string,
    @Param('id') id: string,
    @Body() dto: RemoveProcessingRecordDto,
    @CurrentUser() user: AuthUser
  ) {
    return this.processingService.removeRecord(komunitasId, id, user, dto.reason);
  }
}
