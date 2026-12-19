import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { GlobalRole } from '@green-community/types';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { RolesGuard } from '../common/guards/roles.guard';
import { BulkReviewDto } from './dto/bulk-review.dto';
import { CreatePostAdminDto } from './dto/create-post-admin.dto';
import { DeletePostAdminDto } from './dto/delete-post-admin.dto';
import { ListPostsAdminQueryDto } from './dto/list-posts-admin-query.dto';
import { ListQueueQueryDto } from './dto/list-queue-query.dto';
import { RestorePostAdminDto } from './dto/restore-post-admin.dto';
import { ReviewQueueItemDto } from './dto/review-queue-item.dto';
import { UpdatePostAdminDto } from './dto/update-post-admin.dto';
import { MODERATION_STANDARD_REASONS } from './moderation.constants';
import { ModerationService } from './moderation.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(GlobalRole.SUPER_ADMIN, GlobalRole.REGIONAL_ADMIN)
@Controller('moderation')
export class ModerationController {
  constructor(private readonly moderationService: ModerationService) {}

  // Keputusan tim No. 76: daftar alasan baku moderator.
  @Get('reasons')
  listReasons() {
    return { reasons: MODERATION_STANDARD_REASONS };
  }

  @Get('queue')
  listQueue(@Query() query: ListQueueQueryDto, @CurrentUser() user: AuthUser) {
    return this.moderationService.listQueue(query.status ?? 'PENDING', query.targetType, query.page ?? 1, query.pageSize ?? 20, user.id, {
      komunitasId: query.komunitasId,
      search: query.search
    });
  }

  // Admin A4-D5: massal; didaftarkan sebelum `queue/:id`.
  @Patch('queue/bulk')
  bulkReview(@Body() dto: BulkReviewDto, @CurrentUser() user: AuthUser) {
    return this.moderationService.bulkReview(dto.ids, dto.action, dto.reason, user.id);
  }

  // Admin A4: pulihkan komentar yang disembunyikan (memakai ulang logika unhideComment).
  @Post('comments/:id/restore')
  restoreComment(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.moderationService.restoreComment(id, user);
  }

  @Patch('queue/:id')
  review(@Param('id') id: string, @Body() dto: ReviewQueueItemDto, @CurrentUser() user: AuthUser) {
    return this.moderationService.review(id, user.id, dto.action, dto.reason, true);
  }

  @Get('posts')
  listPosts(@Query() query: ListPostsAdminQueryDto, @CurrentUser() user: AuthUser) {
    return this.moderationService.listPosts(
      query.status,
      query.komunitasId,
      query.search,
      query.page ?? 1,
      query.pageSize ?? 20,
      query.sortBy,
      query.sortOrder,
      user.id
    );
  }

  @Get('posts/:id')
  getPost(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.moderationService.getPostDetail(id, user.id);
  }

  // M7: tayangkan kembali post yang disembunyikan (alasan wajib; audit + notifikasi penulis).
  @Post('posts/:id/restore')
  restorePost(@Param('id') id: string, @Body() dto: RestorePostAdminDto, @CurrentUser() user: AuthUser) {
    return this.moderationService.restorePost(id, dto.reason, user.id);
  }

  @Post('posts')
  createPost(@CurrentUser() user: AuthUser, @Body() dto: CreatePostAdminDto) {
    return this.moderationService.createPost(user.id, dto);
  }

  @Patch('posts/:id')
  updatePost(@Param('id') id: string, @Body() dto: UpdatePostAdminDto, @CurrentUser() user: AuthUser) {
    return this.moderationService.updatePost(id, dto, user.id);
  }

  // C12: pelaku dan alasan (opsional, body `{ reason }`) disimpan di post dan AuditLog.
  @Delete('posts/:id')
  deletePost(@Param('id') id: string, @Body() dto: DeletePostAdminDto, @CurrentUser() user: AuthUser) {
    return this.moderationService.deletePost(id, user.id, dto?.reason);
  }
}
