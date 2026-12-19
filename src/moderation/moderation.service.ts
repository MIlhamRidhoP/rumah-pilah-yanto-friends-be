import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional
} from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import { komunitasInRegion, regionScopeForActor } from '../common/admin-wilayah';
import { assertAdminRegionForKomunitas } from '../common/super-admin';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { notifyPengurusAdminChange, withAdminMark } from '../common/admin-ubah-data';
import type { AuthUser } from '@green-community/types';
import { CommunityFeedService } from '../community-feed/community-feed.service';
import { MODERATION_STANDARD_REASONS, visibleModerationReason } from './moderation.constants';
import { ilikeContains } from '../common/teks-like';

const DEFAULT_PAGE_SIZE = 20;

interface QueuePreview {
  snippet: string | null;
  authorName: string | null;
}

@Injectable()
export class ModerationService {
  private readonly logger = new Logger(ModerationService.name);

  constructor(
    private readonly prisma: PrismaService,
    // UI11: pemberitahuan ke penulis dan pelapor. Opsional supaya pemakai lama tetap bisa membuat service tanpa notifikasi.
    @Optional() @Inject(NotificationsService) private readonly notifications?: Pick<NotificationsService, 'notify'>,
    // Admin A4: pulihkan komentar memakai ulang logika unhideComment milik feed.
    @Optional() @Inject(CommunityFeedService) private readonly feed?: Pick<CommunityFeedService, 'unhideComment'>
  ) {}

  /**
   * Butir 8 (pagar wilayah moderasi). Aturan: Admin Wilayah (regionScope) hanya melihat/bertindak atas konten yang punya komunitasId di
   * komunitas sewilayah. Konten tanpa komunitasId (post global) tetap dapat diakses (tidak ada wilayah untuk dicocokkan). Komentar
   * ikut komunitas post-nya; rating ikut komunitas yang dinilai. Super Admin dan pemanggil tanpa `actorId` tidak dibatasi;
   * REGIONAL_ADMIN tanpa regionScope ditolak 403 (butir 2).
   */
  private async assertKomunitasInRegion(actorId: string | undefined, komunitasId: string | null | undefined) {
    if (!actorId || !komunitasId) return;
    await assertAdminRegionForKomunitas(this.prisma, { id: actorId, globalRole: true }, komunitasId);
  }

  private async assertTargetInRegion(actorId: string | undefined, targetType: 'POST' | 'COMMENT' | 'RATING', targetId: string) {
    if (!actorId || (await regionScopeForActor(this.prisma, actorId)) === null) return;
    let komunitasId: string | null | undefined;
    if (targetType === 'POST') {
      komunitasId = (await this.prisma.communityPost.findUnique({ where: { id: targetId }, select: { komunitasId: true } }))?.komunitasId;
    } else if (targetType === 'COMMENT') {
      komunitasId = (
        await this.prisma.postComment.findUnique({ where: { id: targetId }, select: { post: { select: { komunitasId: true } } } })
      )?.post.komunitasId;
    } else {
      komunitasId = (await this.prisma.komunitasRating.findUnique({ where: { id: targetId }, select: { komunitasId: true } }))?.komunitasId;
    }
    await this.assertKomunitasInRegion(actorId, komunitasId);
  }

  /** UI11: laporan PENDING atas post yang sama ditutup (REMOVED) di transaksi penghapusan; mengembalikan pelapornya. */
  private async closePendingPostReports(tx: Prisma.TransactionClient, postId: string, reviewerId: string | null): Promise<string[]> {
    const pending = await tx.moderationQueueItem.findMany({
      where: { targetType: 'POST', targetId: postId, status: 'PENDING' },
      select: { id: true, reportedById: true }
    });
    if (pending.length === 0) return [];
    await tx.moderationQueueItem.updateMany({
      where: { id: { in: pending.map((p) => p.id) } },
      data: { status: 'REMOVED', reviewedById: reviewerId, reviewedAt: new Date() }
    });
    return pending.map((p) => p.reportedById).filter((id): id is string => !!id);
  }

  /**
   * UI11 + Keputusan tim No. 76: setelah commit. Penulis tahu post-nya disembunyikan beserta alasan bakunya
   * (hanya dari daftar baku MODERATION_STANDARD_REASONS agar teks bebas internal tidak bocor). Pelapor tahu laporannya ditindaklanjuti.
   */
  private async notifyPostRemoved(postId: string, authorId: string | null, reporterIds: string[], reason?: string | null) {
    if (!this.notifications) return;
    const shownReason = visibleModerationReason(reason);
    try {
      if (authorId) {
        await this.notifications.notify(
          authorId,
          'MODERATION',
          'Post Anda disembunyikan',
          `Salah satu post Anda disembunyikan oleh moderator. Alasan: ${shownReason}.`,
          { postId, reason: shownReason }
        );
      }
      for (const reporterId of new Set(reporterIds)) {
        if (reporterId === authorId) continue;
        await this.notifications.notify(
          reporterId,
          'MODERATION',
          'Laporan Anda ditindaklanjuti',
          'Post yang Anda laporkan sudah ditinjau dan disembunyikan oleh moderator. Terima kasih.',
          { postId }
        );
      }
    } catch (err) {
      this.logger.error(`Gagal mengirim notifikasi moderasi post ${postId}: ${(err as Error).message}`);
    }
  }

  /** Keputusan tim No. 76: beri tahu penulis komentar alasan baku saat komentarnya disembunyikan moderator. */
  private async notifyCommentRemoved(commentId: string, authorId: string | null, reason?: string | null) {
    if (!this.notifications || !authorId) return;
    const shownReason = visibleModerationReason(reason);
    try {
      await this.notifications.notify(
        authorId,
        'MODERATION',
        'Komentar Anda disembunyikan',
        `Salah satu komentar Anda disembunyikan oleh moderator. Alasan: ${shownReason}.`,
        { commentId, reason: shownReason }
      );
    } catch (err) {
      this.logger.error(`Gagal mengirim notifikasi moderasi komentar ${commentId}: ${(err as Error).message}`);
    }
  }

  async listQueue(
    status: 'PENDING' | 'APPROVED' | 'REMOVED' = 'PENDING',
    targetType?: 'POST' | 'COMMENT' | 'RATING',
    page = 1,
    pageSize = DEFAULT_PAGE_SIZE,
    actorId?: string,
    filters: { komunitasId?: string; search?: string } = {}
  ) {
    const region = await regionScopeForActor(this.prisma, actorId);
    if (filters.komunitasId) await this.assertKomunitasInRegion(actorId, filters.komunitasId);
    const search = filters.search?.trim() || undefined;
    const where: Prisma.ModerationQueueItemWhereInput = { status, ...(targetType ? { targetType } : {}) };
    const and: Prisma.ModerationQueueItemWhereInput[] = [where];

    if (region || filters.komunitasId) {
      // Lingkup: komunitasId tertentu (konten global tidak ikut), atau wilayah Admin (konten global tetap ikut).
      const postScope: Prisma.CommunityPostWhereInput = filters.komunitasId
        ? { komunitasId: filters.komunitasId }
        : { OR: [{ komunitasId: null }, { komunitas: komunitasInRegion(region as string) }] };
      const ratingScope: Prisma.KomunitasRatingWhereInput = filters.komunitasId
        ? { komunitasId: filters.komunitasId }
        : { komunitas: komunitasInRegion(region as string) };
      const [posts, comments, ratings] = await Promise.all([
        this.prisma.communityPost.findMany({ where: postScope, select: { id: true } }),
        this.prisma.postComment.findMany({ where: { post: postScope }, select: { id: true } }),
        this.prisma.komunitasRating.findMany({ where: ratingScope, select: { id: true } })
      ]);
      and.push({
        OR: [
          { targetType: 'POST', targetId: { in: posts.map((p) => p.id) } },
          { targetType: 'COMMENT', targetId: { in: comments.map((c) => c.id) } },
          { targetType: 'RATING', targetId: { in: ratings.map((r) => r.id) } }
        ]
      });
    }
    if (search) {
      const like = ilikeContains(search);
      const [posts, comments, ratings] = await Promise.all([
        this.prisma.communityPost.findMany({ where: { content: like }, select: { id: true } }),
        this.prisma.postComment.findMany({ where: { content: like }, select: { id: true } }),
        this.prisma.komunitasRating.findMany({ where: { comment: like }, select: { id: true } })
      ]);
      and.push({
        OR: [
          { reportReason: like },
          { targetType: 'POST', targetId: { in: posts.map((p) => p.id) } },
          { targetType: 'COMMENT', targetId: { in: comments.map((c) => c.id) } },
          { targetType: 'RATING', targetId: { in: ratings.map((r) => r.id) } }
        ]
      });
    }
    const finalWhere: Prisma.ModerationQueueItemWhereInput = { AND: and };

    const [total, items] = await Promise.all([
      this.prisma.moderationQueueItem.count({ where: finalWhere }),
      this.prisma.moderationQueueItem.findMany({
        where: finalWhere,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { createdAt: 'desc' }
      })
    ]);

    const postIds = items.filter((i) => i.targetType === 'POST').map((i) => i.targetId);
    const commentIds = items.filter((i) => i.targetType === 'COMMENT').map((i) => i.targetId);
    const ratingIds = items.filter((i) => i.targetType === 'RATING').map((i) => i.targetId);
    const reporterIds = items.map((i) => i.reportedById).filter((id): id is string => !!id);
    const reviewerIds = [...new Set(items.map((i) => i.reviewedById).filter((id): id is string => !!id))];

    const [posts, comments, ratings, reporters, reviewers] = await Promise.all([
      postIds.length
        ? this.prisma.communityPost.findMany({
            where: { id: { in: postIds } },
            select: {
              id: true,
              content: true,
              komunitasId: true,
              komunitas: { select: { name: true } },
              author: { select: { name: true } }
            }
          })
        : Promise.resolve([]),
      commentIds.length
        ? this.prisma.postComment.findMany({
            where: { id: { in: commentIds } },
            select: {
              id: true,
              content: true,
              author: { select: { name: true } },
              post: { select: { content: true, komunitasId: true, komunitas: { select: { name: true } } } }
            }
          })
        : Promise.resolve([]),
      ratingIds.length
        ? this.prisma.komunitasRating.findMany({
            where: { id: { in: ratingIds } },
            select: {
              id: true,
              comment: true,
              score: true,
              komunitasId: true,
              komunitas: { select: { name: true } },
              author: { select: { name: true } }
            }
          })
        : Promise.resolve([]),
      reporterIds.length
        ? this.prisma.user.findMany({ where: { id: { in: reporterIds } }, select: { id: true, name: true } })
        : Promise.resolve([]),
      reviewerIds.length
        ? this.prisma.user.findMany({
            where: { id: { in: reviewerIds } },
            select: { id: true, name: true, globalRoles: { select: { role: true }, take: 1 } }
          })
        : Promise.resolve([])
    ]);

    const postMap = new Map(posts.map((p) => [p.id, p]));
    const commentMap = new Map(comments.map((c) => [c.id, c]));
    const ratingMap = new Map(ratings.map((r) => [r.id, r]));
    const reporterMap = new Map(reporters.map((r) => [r.id, r.name]));
    const reviewerMap = new Map(reviewers.map((r) => [r.id, { name: r.name, role: r.globalRoles[0]?.role ?? null }]));

    const preview = (targetType: string, targetId: string): QueuePreview => {
      if (targetType === 'POST') {
        const post = postMap.get(targetId);
        return { snippet: post ? post.content.slice(0, 140) : null, authorName: post?.author.name ?? null };
      }
      if (targetType === 'COMMENT') {
        const comment = commentMap.get(targetId);
        return { snippet: comment ? comment.content.slice(0, 140) : null, authorName: comment?.author.name ?? null };
      }
      const rating = ratingMap.get(targetId);
      return {
        snippet: rating ? `Skor ${rating.score}${rating.comment ? ' - ' + rating.comment.slice(0, 120) : ''}` : null,
        authorName: rating?.author.name ?? null
      };
    };
    // Admin A4: komunitas konten dan cuplikan post induk (komentar), untuk kolom tabel/panel Admin.
    const context = (targetType: string, targetId: string) => {
      if (targetType === 'POST') {
        const p = postMap.get(targetId);
        return { komunitasId: p?.komunitasId ?? null, komunitasName: p?.komunitas?.name ?? null, parentPostSnippet: null as string | null };
      }
      if (targetType === 'COMMENT') {
        const c = commentMap.get(targetId);
        return {
          komunitasId: c?.post.komunitasId ?? null,
          komunitasName: c?.post.komunitas?.name ?? null,
          parentPostSnippet: c ? c.post.content.slice(0, 140) : null
        };
      }
      const r = ratingMap.get(targetId);
      return { komunitasId: r?.komunitasId ?? null, komunitasName: r?.komunitas?.name ?? null, parentPostSnippet: null as string | null };
    };

    return {
      items: items.map((item) => {
        const reviewer = item.reviewedById ? reviewerMap.get(item.reviewedById) : undefined;
        return {
          ...item,
          preview: preview(item.targetType, item.targetId),
          reporterName: item.reportedById ? (reporterMap.get(item.reportedById) ?? null) : null,
          ...context(item.targetType, item.targetId),
          reviewedByName: reviewer?.name ?? null,
          // Peran pemutus: peran global (SUPER_ADMIN | REGIONAL_ADMIN); null bila belum diputus atau pemutus tidak memegang peran global.
          reviewedByRole: reviewer?.role ?? null
        };
      }),
      total,
      page,
      pageSize
    };
  }

  /** A4-D4: alasan baku wajib (huruf besar/kecil diabaikan) saat Admin menyembunyikan konten. */
  private assertStandardReason(reason: string | undefined) {
    const t = (reason ?? '').trim().toLowerCase();
    if (!MODERATION_STANDARD_REASONS.some((r) => r.toLowerCase() === t)) {
      throw new BadRequestException(`Pilih salah satu alasan baku: ${MODERATION_STANDARD_REASONS.join('; ')}`);
    }
  }

  /**
   * Admin A4-D5: Biarkan/Sembunyikan banyak laporan sekaligus (maks. 100). Tiap item lewat `review` (pagar wilayah, audit, notifikasi);
   * item di luar wilayah, sudah diputus, atau tak ditemukan dilewati. REMOVE wajib alasan baku (A4-D4).
   */
  async bulkReview(ids: string[], action: 'APPROVE' | 'REMOVE', reason: string | undefined, reviewerId: string) {
    await regionScopeForActor(this.prisma, reviewerId); // Admin Wilayah tanpa wilayah: 403 untuk seluruh permintaan
    if (action === 'REMOVE') this.assertStandardReason(reason);
    const unique = [...new Set(ids)];
    const rows = new Map(
      (await this.prisma.moderationQueueItem.findMany({ where: { id: { in: unique } }, select: { id: true, status: true } })).map((r) => [
        r.id,
        r
      ])
    );
    const hasil: { id: string; status: 'BERHASIL' | 'DILEWATI'; alasan: string | null }[] = [];
    for (const id of unique) {
      const row = rows.get(id);
      const skip = (alasan: string) => hasil.push({ id, status: 'DILEWATI', alasan });
      if (!row) skip('Laporan tidak ditemukan');
      else if (row.status !== 'PENDING') skip('Laporan sudah diputuskan');
      else {
        try {
          await this.review(id, reviewerId, action, reason);
          hasil.push({ id, status: 'BERHASIL', alasan: null });
        } catch (err) {
          if (!(err instanceof BadRequestException || err instanceof ForbiddenException || err instanceof NotFoundException)) throw err;
          skip(err.message);
        }
      }
    }
    const berhasil = hasil.filter((h) => h.status === 'BERHASIL').length;
    return { total: hasil.length, berhasil, dilewati: hasil.length - berhasil, hasil };
  }

  /** Admin A4: pulihkan komentar yang disembunyikan; memakai ulang `unhideComment` feed (pagar wilayah + audit + jalur Admin). */
  async restoreComment(commentId: string, actor: AuthUser) {
    if (!this.feed) throw new BadRequestException('Pemulihan komentar tidak tersedia');
    return this.feed.unhideComment(commentId, actor);
  }

  async listPosts(
    status?: 'PENDING' | 'APPROVED' | 'REMOVED',
    komunitasId?: string,
    search?: string,
    page = 1,
    pageSize = DEFAULT_PAGE_SIZE,
    sortBy?: 'status' | 'createdAt' | 'commentCount',
    sortOrder?: 'asc' | 'desc',
    actorId?: string
  ) {
    const region = await regionScopeForActor(this.prisma, actorId);
    if (region && komunitasId) await this.assertKomunitasInRegion(actorId, komunitasId);
    const where: Prisma.CommunityPostWhereInput = {
      ...(status ? { status } : {}),
      ...(komunitasId ? { komunitasId } : {}),
      ...(region && !komunitasId ? { OR: [{ komunitasId: null }, { komunitas: komunitasInRegion(region) }] } : {}),
      ...(search ? { content: ilikeContains(search) } : {})
    };

    const order = sortOrder ?? 'desc';
    const orderBy =
      sortBy === 'commentCount' ? { comments: { _count: order } } : sortBy ? { [sortBy]: order } : { createdAt: 'desc' as const };

    const [total, posts] = await Promise.all([
      this.prisma.communityPost.count({ where }),
      this.prisma.communityPost.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy,
        include: {
          author: { select: { id: true, name: true, avatarUrl: true } },
          komunitas: { select: { name: true } },
          _count: { select: { comments: true } }
        }
      })
    ]);

    return {
      items: posts.map((p) => {
        const { komunitas, _count, ...rest } = p;
        // removedByAuthor: REMOVED tanpa penanda moderator = dihapus penulisnya sendiri (tidak bisa ditayangkan kembali oleh Admin).
        return {
          ...rest,
          komunitasName: komunitas?.name ?? null,
          commentCount: _count.comments,
          removedByAuthor: p.status === 'REMOVED' && !p.moderatedById
        };
      }),
      total,
      page,
      pageSize
    };
  }

  async getPostDetail(id: string, actorId?: string) {
    const post = await this.prisma.communityPost.findUnique({
      where: { id },
      include: {
        author: { select: { id: true, name: true, avatarUrl: true } },
        komunitas: { select: { name: true } },
        moderatedBy: { select: { id: true, name: true } },
        comments: {
          orderBy: { createdAt: 'asc' },
          include: { author: { select: { id: true, name: true, avatarUrl: true } } }
        }
      }
    });

    if (!post) {
      throw new NotFoundException('Post tidak ditemukan');
    }
    await this.assertKomunitasInRegion(actorId, post.komunitasId);

    const { komunitas, ...rest } = post;
    return { ...rest, komunitasName: komunitas?.name ?? null, removedByAuthor: post.status === 'REMOVED' && !post.moderatedById };
  }

  async createPost(authorId: string, dto: { komunitasId?: string; content: string; mediaUrls?: string[] }) {
    // C20: komunitasId yang tidak ada dulu menjadi 500 (pelanggaran foreign key); kini 400.
    if (dto.komunitasId) {
      await this.assertKomunitasInRegion(authorId, dto.komunitasId);
      const komunitas = await this.prisma.komunitas.findFirst({ where: { id: dto.komunitasId, deletedAt: null }, select: { id: true } });
      if (!komunitas) throw new BadRequestException('Komunitas tidak ditemukan');
    }
    return this.prisma.communityPost.create({
      data: {
        komunitasId: dto.komunitasId ?? null,
        authorId,
        content: dto.content,
        mediaUrls: dto.mediaUrls ?? []
      }
    });
  }

  /**
   * C12: setiap perubahan isi/status post oleh moderator ditulis ke AuditLog `MODERATION_POST_UPDATE` (hanya kolom yang berubah, nilai
   * lama dan baru, pelaku, alasan) di transaksi yang sama. Menyembunyikan post (status menjadi REMOVED) wajib beralasan. Kemampuan
   * mengubah isi tetap ada (keputusan tim); simpan tanpa perubahan tidak menulis apa pun.
   */
  async updatePost(
    id: string,
    dto: { content?: string; mediaUrls?: string[]; status?: 'PENDING' | 'APPROVED' | 'REMOVED'; reason?: string },
    moderatorId?: string
  ) {
    const existing = await this.prisma.communityPost.findUnique({
      where: { id },
      select: { id: true, status: true, content: true, mediaUrls: true, authorId: true, komunitasId: true, moderatedById: true }
    });
    if (!existing) {
      throw new NotFoundException('Post tidak ditemukan');
    }
    await this.assertKomunitasInRegion(moderatorId, existing.komunitasId);
    // Post REMOVED tanpa penanda moderator = dihapus penulisnya sendiri; tidak boleh ditayangkan lagi (sama dengan restorePost).
    if (existing.status === 'REMOVED' && dto.status === 'APPROVED' && !existing.moderatedById) {
      throw new ConflictException('Postingan ini dihapus oleh penulisnya dan tidak dapat ditampilkan kembali.');
    }
    const reason = dto.reason?.trim() || null;
    const diff: Record<string, { from: unknown; to: unknown }> = {};
    if (dto.content !== undefined && dto.content !== existing.content) diff.content = { from: existing.content, to: dto.content };
    if (dto.mediaUrls !== undefined && JSON.stringify(dto.mediaUrls) !== JSON.stringify(existing.mediaUrls)) {
      diff.mediaUrls = { from: existing.mediaUrls, to: dto.mediaUrls };
    }
    const statusChanged = dto.status !== undefined && dto.status !== existing.status;
    if (statusChanged) diff.status = { from: existing.status, to: dto.status };
    if (statusChanged && dto.status === 'REMOVED' && !reason) {
      throw new BadRequestException('Alasan wajib diisi saat menyembunyikan post');
    }

    const removed = statusChanged && dto.status === 'REMOVED';
    let reporterIds: string[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.communityPost.update({
        where: { id },
        data: {
          ...(diff.content ? { content: dto.content } : {}),
          ...(diff.mediaUrls ? { mediaUrls: dto.mediaUrls } : {}),
          ...(statusChanged ? { status: dto.status } : {}),
          // Stamp who moderated, when, and why on any status change from the console.
          ...(statusChanged ? { moderatedById: moderatorId ?? null, moderatedAt: new Date(), moderationReason: reason } : {})
        }
      });
      if (Object.keys(diff).length > 0) {
        await tx.auditLog.create({
          data: {
            actorId: moderatorId ?? null,
            action: 'MODERATION_POST_UPDATE',
            entityType: 'CommunityPost',
            entityId: id,
            komunitasId: existing.komunitasId,
            diff: { ...diff, reason } as Prisma.InputJsonValue
          }
        });
      }
      if (removed) reporterIds = await this.closePendingPostReports(tx, id, moderatorId ?? null);
      return updated;
    });
    if (removed) await this.notifyPostRemoved(id, existing.authorId, reporterIds, reason);
    return result;
  }

  /**
   * M7: Admin (sewilayah) menayangkan kembali post yang disembunyikan (status REMOVED menjadi APPROVED). Alasan wajib 5-300 karakter,
   * dicatat di AuditLog `MODERATION_POST_RESTORE`; penulis diberi tahu. Sematan yang dulu dilepas tidak dikembalikan.
   */
  async restorePost(id: string, reason: string, moderatorId?: string) {
    const existing = await this.prisma.communityPost.findUnique({
      where: { id },
      select: { id: true, status: true, authorId: true, komunitasId: true, moderationReason: true, moderatedById: true }
    });
    if (!existing) throw new NotFoundException('Post tidak ditemukan');
    await this.assertKomunitasInRegion(moderatorId, existing.komunitasId);
    // Hanya post yang disembunyikan moderator (Admin/Pengurus menyetel moderatedById) yang bisa dipulihkan; hapus-oleh-penulis tidak.
    if (existing.status === 'REMOVED' && !existing.moderatedById) {
      throw new ConflictException('Postingan ini dihapus oleh penulisnya dan tidak dapat ditampilkan kembali.');
    }
    const why = reason?.trim() ?? '';
    if (why.length < 5) throw new BadRequestException('Alasan minimal 5 karakter');
    if (why.length > 300) throw new BadRequestException('Alasan maksimal 300 karakter');
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.communityPost.updateMany({
        where: { id, status: 'REMOVED', moderatedById: { not: null } },
        data: { status: 'APPROVED', moderatedById: null, moderatedAt: null, moderationReason: null }
      });
      if (claimed.count !== 1) throw new ConflictException('Post ini tidak sedang disembunyikan');
      await tx.auditLog.create({
        data: {
          actorId: moderatorId ?? null,
          action: 'MODERATION_POST_RESTORE',
          entityType: 'CommunityPost',
          entityId: id,
          komunitasId: existing.komunitasId,
          diff: { status: { from: 'REMOVED', to: 'APPROVED' }, reason: why, previousReason: existing.moderationReason }
        }
      });
    });
    if (this.notifications && existing.authorId && existing.authorId !== moderatorId) {
      try {
        await this.notifications.notify(
          existing.authorId,
          'MODERATION',
          'Post Anda ditampilkan kembali',
          `Moderator menampilkan kembali post Anda. Catatan: ${why}`,
          { postId: id }
        );
      } catch (err) {
        this.logger.error(`Gagal mengirim notifikasi pemulihan post ${id}: ${(err as Error).message}`);
      }
    }
    return { id, status: 'APPROVED' as const, hidden: false as const };
  }

  /**
   * "Hapus" = sembunyikan (status REMOVED; baris tetap ada). C12: pelaku, waktu, dan alasan disimpan di post dan AuditLog
   * `MODERATION_POST_DELETE`. Alasan masih opsional karena FE belum mengirimnya.
   */
  async deletePost(id: string, moderatorId?: string, reason?: string) {
    const existing = await this.prisma.communityPost.findUnique({
      where: { id },
      select: { id: true, status: true, authorId: true, komunitasId: true }
    });
    if (!existing) {
      throw new NotFoundException('Post tidak ditemukan');
    }
    await this.assertKomunitasInRegion(moderatorId, existing.komunitasId);
    if (existing.status === 'REMOVED') return { id: existing.id, status: existing.status };
    const why = reason?.trim() || null;
    let reporterIds: string[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.communityPost.update({
        where: { id },
        data: { status: 'REMOVED', moderatedById: moderatorId ?? null, moderatedAt: new Date(), moderationReason: why },
        select: { id: true, status: true }
      });
      await tx.auditLog.create({
        data: {
          actorId: moderatorId ?? null,
          action: 'MODERATION_POST_DELETE',
          entityType: 'CommunityPost',
          entityId: id,
          komunitasId: existing.komunitasId,
          diff: { status: { from: existing.status, to: 'REMOVED' }, reason: why }
        }
      });
      reporterIds = await this.closePendingPostReports(tx, id, moderatorId ?? null);
      return updated;
    });
    await this.notifyPostRemoved(id, existing.authorId, reporterIds, why);
    return result;
  }

  /**
   * `requireStandardReason` (A4-D4, dipasang controller): Admin yang menyembunyikan (REMOVE) wajib memilih alasan baku
   * (MODERATION_STANDARD_REASONS). Pemanggil lama (tes/service) tetap boleh tanpa alasan.
   */
  async review(id: string, reviewerId: string, action: 'APPROVE' | 'REMOVE', reason?: string, requireStandardReason = false) {
    if (requireStandardReason && action === 'REMOVE') this.assertStandardReason(reason);
    const item = await this.prisma.moderationQueueItem.findUnique({ where: { id } });
    if (!item) {
      throw new NotFoundException('Item moderasi tidak ditemukan');
    }
    await this.assertTargetInRegion(reviewerId, item.targetType, item.targetId);

    const newStatus = action === 'APPROVE' ? 'APPROVED' : 'REMOVED';
    const chosenReason = reason?.trim() || item.reportReason;
    const removedPost: { authorId: string; reporterIds: string[] }[] = [];
    const removedComment: { authorId: string }[] = [];
    let commentKomunitasId: string | null = null;

    const result = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.moderationQueueItem.update({
        where: { id },
        data: { status: newStatus, reviewedById: reviewerId, reviewedAt: new Date() }
      });

      if (action === 'REMOVE') {
        if (item.targetType === 'POST') {
          // C12: jejak hapus lewat antrean laporan (status lama dibaca di transaksi yang sama).
          const before = await tx.communityPost.findUnique({
            where: { id: item.targetId },
            select: { status: true, authorId: true, komunitasId: true }
          });
          if (before && before.status !== 'REMOVED') {
            await tx.auditLog.create({
              data: {
                actorId: reviewerId,
                action: 'MODERATION_QUEUE_REMOVE',
                entityType: 'CommunityPost',
                entityId: item.targetId,
                // Pengurus tahap 5 (keputusan No. 18): aksi Admin pada pos komunitas harus tampil di jejak komunitas itu.
                komunitasId: before.komunitasId,
                diff: { status: { from: before.status, to: 'REMOVED' }, reason: chosenReason, queueItemId: item.id }
              }
            });
          }
          await tx.communityPost.updateMany({
            where: { id: item.targetId },
            data: {
              status: 'REMOVED',
              moderatedById: reviewerId,
              moderatedAt: new Date(),
              moderationReason: chosenReason
            }
          });
          if (before && before.status !== 'REMOVED') {
            const others = await this.closePendingPostReports(tx, item.targetId, reviewerId);
            removedPost.push({ authorId: before.authorId, reporterIds: [...(item.reportedById ? [item.reportedById] : []), ...others] });
          }
        } else if (item.targetType === 'COMMENT') {
          const beforeComment = await tx.postComment.findUnique({
            where: { id: item.targetId },
            select: { status: true, authorId: true, postId: true, post: { select: { komunitasId: true } } }
          });
          await tx.postComment.updateMany({
            where: { id: item.targetId },
            data: { status: 'REMOVED', moderationReason: chosenReason, moderatedById: reviewerId, moderatedAt: new Date() }
          });
          if (beforeComment && beforeComment.status !== 'REMOVED') {
            removedComment.push({ authorId: beforeComment.authorId });
            // Admin A4: jejak audit penyembunyian komentar lewat antrean (tampil di jejak komunitas itu), ditandai byAdmin.
            await tx.auditLog.create({
              data: {
                actorId: reviewerId,
                action: 'MODERATION_QUEUE_REMOVE',
                entityType: 'PostComment',
                entityId: item.targetId,
                komunitasId: beforeComment.post.komunitasId,
                diff: withAdminMark(
                  { globalRole: true as never },
                  {
                    status: { from: beforeComment.status, to: 'REMOVED' },
                    reason: chosenReason,
                    queueItemId: item.id,
                    postId: beforeComment.postId
                  }
                ) as Prisma.InputJsonValue
              }
            });
            commentKomunitasId = beforeComment.post.komunitasId;
          }
        }
        // RATING has no moderation-status field of its own on KomunitasRating, so there's nothing to cascade to.
      }

      return updated;
    });
    for (const r of removedPost) await this.notifyPostRemoved(item.targetId, r.authorId, r.reporterIds, chosenReason);
    for (const c of removedComment) await this.notifyCommentRemoved(item.targetId, c.authorId, chosenReason);
    if (removedComment.length > 0 && commentKomunitasId) {
      // Admin A4: Pengurus komunitas diberi tahu bahwa Admin menyembunyikan komentar di komunitasnya.
      await notifyPengurusAdminChange(
        this.prisma,
        { id: reviewerId, globalRole: 'REGIONAL_ADMIN' as never },
        commentKomunitasId,
        'sebuah komentar (disembunyikan)',
        visibleModerationReason(chosenReason),
        { action: 'MODERATION_QUEUE_REMOVE', commentId: item.targetId, queueItemId: item.id }
      );
    }
    return result;
  }
}
