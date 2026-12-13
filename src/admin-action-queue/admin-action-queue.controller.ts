import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { GlobalRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { AdminActionQueueService } from './admin-action-queue.service';

// Admin global saja; pagar wilayah dan 403 REGIONAL_ADMIN tanpa regionScope ditegakkan di service. Hanya membaca.
@Controller('admin/action-queue')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
export class AdminActionQueueController {
  constructor(private readonly service: AdminActionQueueService) {}

  @Get()
  get(@CurrentUser() user: AuthUser) {
    return this.service.get(user.id);
  }

  // Daftar gabungan berhalaman (anomali + setoran + pendaftaran + penukaran + moderasi). Didaftarkan di rute statis 'items'.
  @Get('items')
  items(
    @Query('jenis') jenis: string | undefined,
    @Query('keparahan') keparahan: string | undefined,
    @Query('komunitasId') komunitasId: string | undefined,
    @Query('q') q: string | undefined,
    @Query('sort') sort: string | undefined,
    @Query('page') page: string | undefined,
    @Query('pageSize') pageSize: string | undefined,
    @Query('from') from: string | undefined,
    @Query('to') to: string | undefined,
    @CurrentUser() user: AuthUser
  ) {
    return this.service.items(user.id, {
      jenis,
      keparahan,
      komunitasId,
      q,
      sort,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
      from,
      to
    });
  }
}
