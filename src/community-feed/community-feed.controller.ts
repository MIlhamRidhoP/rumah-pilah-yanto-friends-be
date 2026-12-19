import { Body, Controller, Delete, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { PerluStaf, PerluStafGuard } from '../common/guards/perlu-staf.guard';
import { CreateCommentDto } from './dto/create-comment.dto';
import { CreatePostDto } from './dto/create-post.dto';
import { CreateRatingDto } from './dto/create-rating.dto';
import { HideContentDto } from './dto/hide-content.dto';
import { ListPostsQueryDto, ListRatingsQueryDto } from './dto/list-query.dto';
import { ReportPostDto } from './dto/report-post.dto';
import { UpdateCommentDto } from './dto/update-comment.dto';
import { UpdatePostDto } from './dto/update-post.dto';
import { CommunityFeedService } from './community-feed.service';

@UseGuards(JwtAuthGuard)
@Controller('community-feed')
export class CommunityFeedController {
  constructor(private readonly communityFeedService: CommunityFeedService) {}

  @Get('posts')
  listPosts(@CurrentUser() user: AuthUser, @Query() query: ListPostsQueryDto) {
    return this.communityFeedService.listPosts(query.komunitasId, query.page, query.pageSize, user);
  }

  @Post('posts')
  createPost(@CurrentUser() user: AuthUser, @Body() dto: CreatePostDto) {
    return this.communityFeedService.createPost(user, dto);
  }

  @Get('posts/:id')
  getPost(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.getPostDetail(id, user);
  }

  @Patch('posts/:id')
  updatePost(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto: UpdatePostDto) {
    return this.communityFeedService.updatePost(id, user, dto);
  }

  @Delete('posts/:id')
  deletePost(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.deletePostByAuthor(id, user.id);
  }

  // Sematan feed: Pengurus komunitas post itu atau Admin (ditegakkan di service).
  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus komunitas atau Admin yang dapat menyematkan post' })
  @Post('posts/:id/pin')
  pinPost(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.setPinned(id, true, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({ roles: ['PENGURUS'], admin: true, pesan: 'Hanya Pengurus komunitas atau Admin yang dapat menyematkan post' })
  @Delete('posts/:id/pin')
  unpinPost(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.setPinned(id, false, user);
  }

  // Pengurus tahap 6: sembunyikan/tampilkan kembali post dan komentar di komunitasnya (alasan wajib; ditegakkan di service).
  @Get('hidden')
  listHidden(@Query('komunitasId') komunitasId: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.listHidden(komunitasId, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({
    roles: ['PENGURUS'],
    admin: false,
    pesan: 'Hanya Pengurus komunitas ini yang dapat menyembunyikan atau menampilkan kembali konten'
  })
  @Post('posts/:id/hide')
  hidePost(@Param('id') id: string, @Body() dto: HideContentDto, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.hidePost(id, dto.reason, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({
    roles: ['PENGURUS'],
    admin: false,
    pesan: 'Hanya Pengurus komunitas ini yang dapat menyembunyikan atau menampilkan kembali konten'
  })
  @Post('posts/:id/unhide')
  unhidePost(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.unhidePost(id, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({
    roles: ['PENGURUS'],
    admin: false,
    pesan: 'Hanya Pengurus komunitas ini yang dapat menyembunyikan atau menampilkan kembali konten'
  })
  @Post('comments/:commentId/hide')
  hideComment(@Param('commentId') commentId: string, @Body() dto: HideContentDto, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.hideComment(commentId, dto.reason, user);
  }

  @UseGuards(PerluStafGuard)
  @PerluStaf({
    roles: ['PENGURUS'],
    admin: false,
    pesan: 'Hanya Pengurus komunitas ini yang dapat menyembunyikan atau menampilkan kembali konten'
  })
  @Post('comments/:commentId/unhide')
  unhideComment(@Param('commentId') commentId: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.unhideComment(commentId, user);
  }

  @Post('posts/:id/comments')
  addComment(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto: CreateCommentDto) {
    return this.communityFeedService.addComment(id, user, dto);
  }

  @Patch('comments/:commentId')
  updateComment(@Param('commentId') commentId: string, @CurrentUser() user: AuthUser, @Body() dto: UpdateCommentDto) {
    return this.communityFeedService.updateComment(commentId, user, dto);
  }

  @Delete('comments/:commentId')
  deleteComment(@Param('commentId') commentId: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.deleteComment(commentId, user.id);
  }

  @Post('posts/:id/like')
  likePost(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.toggleLike(id, user);
  }

  @Post('comments/:commentId/like')
  likeComment(@Param('commentId') commentId: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.toggleCommentLike(commentId, user);
  }

  @Post('posts/:id/report')
  reportPost(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto: ReportPostDto) {
    return this.communityFeedService.reportPost(id, user, dto);
  }

  // Admin A4-D8: lapor komentar (UI Anggota ditunda).
  @Post('comments/:commentId/report')
  reportComment(@Param('commentId') commentId: string, @CurrentUser() user: AuthUser, @Body() dto: ReportPostDto) {
    return this.communityFeedService.reportComment(commentId, user, dto);
  }

  @Post('ratings')
  createRating(@CurrentUser() user: AuthUser, @Body() dto: CreateRatingDto) {
    return this.communityFeedService.createRating(user, dto);
  }

  @Patch('ratings/:id')
  updateRating(@Param('id') id: string, @CurrentUser() user: AuthUser, @Body() dto: CreateRatingDto) {
    return this.communityFeedService.updateRating(id, user, dto);
  }

  @Delete('ratings/:id')
  deleteRating(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    return this.communityFeedService.deleteRating(id, user.id);
  }

  @Get('ratings')
  listRatings(@Query() query: ListRatingsQueryDto) {
    return this.communityFeedService.listRatings(query.komunitasId, query.page, query.pageSize);
  }
}
