import { Controller, Get, Inject, Param, Query, UseGuards } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { ListArticlesQueryDto } from './dto/list-articles-query.dto';
import { KnowledgeHubService } from './knowledge-hub.service';

/**
 * Baca TANPA login. Tidak ada guard login di sini, jadi seluruh pembatasan isi ada di service: hanya TAYANG + PUBLIK, select eksplisit
 * (daftar putih). Laju dibatasi per IP oleh `ThrottlerGuard` (lihat public-throttle.ts: 120 permintaan per 60 detik); hanya pengontrol
 * ini yang dibatasi, bukan seluruh API.
 */
@UseGuards(ThrottlerGuard)
@Controller('public/knowledge')
export class KnowledgePublicController {
  constructor(@Inject(KnowledgeHubService) private readonly service: KnowledgeHubService) {}

  @Get()
  list(@Query() query: ListArticlesQueryDto) {
    // includeUnpublished/status dari tamu diabaikan: publicList tidak membacanya.
    return this.service.publicList(query);
  }

  @Get(':slug')
  findBySlug(@Param('slug') slug: string) {
    return this.service.publicFindBySlug(slug);
  }
}
