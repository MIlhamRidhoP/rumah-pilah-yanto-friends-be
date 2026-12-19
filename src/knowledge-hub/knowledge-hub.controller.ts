import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PerluStaf, PerluStafGuard } from '../common/guards/perlu-staf.guard';
import { BulkArticleStatusDto } from './dto/bulk-article-status.dto';
import { CreateArticleDto } from './dto/create-article.dto';
import { ListArticlesQueryDto } from './dto/list-articles-query.dto';
import { PublishArticleDto } from './dto/publish-article.dto';
import { SetStatusDto } from './dto/set-status.dto';
import { UpdateArticleDto } from './dto/update-article.dto';
import { KnowledgeHubService } from './knowledge-hub.service';

@UseGuards(JwtAuthGuard)
@Controller('knowledge-hub/articles')
export class KnowledgeHubController {
  constructor(private readonly knowledgeHubService: KnowledgeHubService) {}

  @Get()
  list(@Query() query: ListArticlesQueryDto, @CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.list(query, user);
  }

  // Rute statis harus sebelum ':slug' agar tidak tertangkap sebagai slug.
  @Get('guide-codes')
  guideCodes(@CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.guideCodes(user);
  }

  // PDF Ilham 7.3 kanan (F3): daftar kode jenis katalog yang belum punya Panduan tayang.
  @Get('missing-guide-codes')
  missingGuideCodes(@Query('komunitasId') komunitasId: string | undefined, @CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.missingGuideCodes(komunitasId, user);
  }

  // Admin A4-D5: massal konten pusat; sebelum ':id' agar tidak tertangkap sebagai id.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: [], admin: true, pesan: 'Hanya Admin yang dapat mengubah status banyak konten sekaligus' })
  @Patch('bulk-status')
  bulkStatus(@Body() dto: BulkArticleStatusDto, @CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.bulkStatus(dto, user);
  }

  @Get(':slug')
  findBySlug(@Param('slug') slug: string, @CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.findBySlug(slug, user);
  }

  // PDF Ilham 7 & 7.1 (F3): pemeriksaan peran (admin global atau Pengurus komunitasnya) dilakukan di service.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus komunitas atau Admin yang dapat mengelola konten Pengetahuan' })
  @Post()
  create(@Body() dto: CreateArticleDto, @CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.create(dto, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus komunitas atau Admin yang dapat mengelola konten Pengetahuan' })
  @Patch(':id')
  update(@Param('id') id: string, @Body() dto: UpdateArticleDto, @CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.update(id, dto, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus komunitas atau Admin yang dapat mengelola konten Pengetahuan' })
  @Patch(':id/status')
  setStatus(@Param('id') id: string, @Body() dto: SetStatusDto, @CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.setStatus(id, dto, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus komunitas atau Admin yang dapat mengelola konten Pengetahuan' })
  @Patch(':id/publish')
  publish(@Param('id') id: string, @Body() dto: PublishArticleDto, @CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.setPublished(id, dto, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus komunitas atau Admin yang dapat mengelola konten Pengetahuan' })
  @Delete(':id')
  remove(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.remove(id, user);
  }
}

/** Admin A4: ringkasan dan urutan FAQ, di bawah `/knowledge-hub` (bukan `/articles`). */
@UseGuards(JwtAuthGuard)
@Controller('knowledge-hub')
export class KnowledgeHubAdminController {
  constructor(private readonly knowledgeHubService: KnowledgeHubService) {}

  @Get('summary')
  summary(@CurrentUser() user: AuthUser) {
    return this.knowledgeHubService.summary(user);
  }

  // Badan permintaan: larik `[{ id, sortOrder }]` (juga diterima `{ items: [...] }`). Validasi isi dilakukan di service.
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: [], admin: true, pesan: 'Urutan FAQ hanya dapat diatur oleh admin pusat' })
  @Patch('faq/order')
  reorderFaq(@Body() body: unknown, @CurrentUser() user: AuthUser) {
    const items = Array.isArray(body) ? body : (body as { items?: unknown } | null)?.items;
    return this.knowledgeHubService.reorderFaq(items as never, user);
  }
}
