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
import { ConfigService } from '@nestjs/config';
import type { AuthUser, PaginatedData } from '@green-community/types';
import { isOwnFeedMediaUrlWith } from '../media/media.service';
import { adminRegionScopeFilter, assertAdminRegionForKomunitas } from '../common/super-admin';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateCommentDto } from './dto/create-comment.dto';
import { CreatePostDto } from './dto/create-post.dto';
import { CreateRatingDto } from './dto/create-rating.dto';
import { ReportPostDto } from './dto/report-post.dto';
import { UpdateCommentDto } from './dto/update-comment.dto';
import { ilikeEquals } from '../common/teks-like';

const DEFAULT_PAGE_SIZE = 20;
const MAX_MEDIA_PER_POST = 4;

/** Pemanggil feed: AuthUser dari JwtStrategy, yang `memberships`-nya hanya keanggotaan ACTIVE (dibaca ulang tiap permintaan). */
type FeedActor = Pick<AuthUser, 'id' | 'globalRole' | 'memberships'>;

const NOT_ACTIVE_MEMBER = 'Anda bukan anggota aktif komunitas ini';

/** Chip peran penulis di feed. ADMIN = pemegang peran global tanpa keanggotaan di komunitas post itu. */
export type PostAuthorRole = 'PENGURUS' | 'PETUGAS' | 'ANGGOTA' | 'ADMIN';
const ROLE_RANK: Record<string, number> = { PENGURUS: 3, PETUGAS: 2, ANGGOTA: 1 };

/** Placeholder komentar yang disembunyikan pengelola (status REMOVED): tanpa isi, penulis, atau suka. */
const HIDDEN_COMMENT_TEXT = 'Komentar ini disembunyikan oleh pengelola.';

@Injectable()
export class CommunityFeedService {
  private readonly logger = new Logger(CommunityFeedService.name);

  constructor(
    private readonly prisma: PrismaService,
    // Pengurus tahap 6: notifikasi ke penulis saat post/komentar disembunyikan. Opsional supaya pemakai lama tetap bisa membuat service tanpa notifikasi.
    @Optional() @Inject(NotificationsService) private readonly notifications?: Pick<NotificationsService, 'notify'>,
    // K1: pembaca konfigurasi untuk memeriksa URL media milik sistem. Tanpa ini (tes lama) dipakai variabel lingkungan proses.
    @Optional() @Inject(ConfigService) private readonly config?: { get(key: string): string | undefined }
  ) {}

  /** K1: maksimal 4 media per post, semuanya URL berkas feed milik sistem (bukan `javascript:` atau domain luar). */
  private assertMediaUrls(urls: string[] | undefined) {
    if (!urls) return;
    if (urls.length > MAX_MEDIA_PER_POST) throw new BadRequestException(`Maksimal ${MAX_MEDIA_PER_POST} foto per postingan`);
    const reader = this.config ?? { get: (key: string) => process.env[key] };
    if (!urls.every((u) => isOwnFeedMediaUrlWith(reader, u))) {
      throw new BadRequestException('Foto harus diunggah lewat aplikasi; alamat gambar dari luar tidak diterima');
    }
  }

  /** B24/B39: anggota aktif (peran apa pun) di komunitas itu. Post/rating tanpa komunitas tidak punya anggota. */
  private assertActiveMember(actor: FeedActor, komunitasId: string | null) {
    if (!komunitasId || !actor.memberships.some((m) => m.komunitasId === komunitasId)) {
      throw new ForbiddenException(NOT_ACTIVE_MEMBER);
    }
  }

  /**
   * Post yang boleh disentuh aktor. `read` (baca detail, lapor): admin global boleh semua post, termasuk yang tidak APPROVED
   * (moderasi). `write` (edit, komentar, suka): hanya anggota aktif komunitas post itu. Selain admin pada `read`, post yang
   * tidak APPROVED (REMOVED oleh moderator, PENDING) diperlakukan tidak ada (B36).
   */
  private async loadAccessiblePost(postId: string, actor: FeedActor, mode: 'read' | 'write') {
    const post = await this.prisma.communityPost.findUnique({
      where: { id: postId },
      select: { id: true, komunitasId: true, authorId: true, status: true }
    });
    const adminRead = mode === 'read' && !!actor.globalRole;
    if (!post || (post.status !== 'APPROVED' && !adminRead)) {
      throw new NotFoundException('Post tidak ditemukan');
    }
    if (!adminRead) this.assertActiveMember(actor, post.komunitasId);
    // Admin Wilayah hanya membaca post komunitas di wilayah tugasnya.
    else if (post.komunitasId) await assertAdminRegionForKomunitas(this.prisma, actor, post.komunitasId);
    return post;
  }

  /**
   * Peran tertinggi tiap penulis di komunitas post-nya (keanggotaan ACTIVE lebih dulu). Kunci `${authorId}:${komunitasId}`.
   * Tanpa keanggotaan: ADMIN bila penulis memegang peran global, selain itu null. Satu kueri keanggotaan + satu kueri peran global.
   */
  private async authorRoles(posts: { authorId: string; komunitasId: string | null }[]): Promise<Map<string, PostAuthorRole | null>> {
    const result = new Map<string, PostAuthorRole | null>();
    const authorIds = [...new Set(posts.map((p) => p.authorId))];
    const komunitasIds = [...new Set(posts.map((p) => p.komunitasId).filter((x): x is string => !!x))];
    if (authorIds.length === 0) return result;
    const [memberships, globals] = await Promise.all([
      komunitasIds.length
        ? this.prisma.komunitasMembership.findMany({
            where: { userId: { in: authorIds }, komunitasId: { in: komunitasIds }, status: 'ACTIVE' },
            select: { userId: true, komunitasId: true, role: true }
          })
        : Promise.resolve([]),
      this.prisma.globalRoleAssignment.findMany({ where: { userId: { in: authorIds } }, select: { userId: true } })
    ]);
    const best = new Map<string, PostAuthorRole>();
    for (const m of memberships) {
      const key = `${m.userId}:${m.komunitasId}`;
      const cur = best.get(key);
      if (!cur || (ROLE_RANK[m.role] ?? 0) > (ROLE_RANK[cur] ?? 0)) best.set(key, m.role as PostAuthorRole);
    }
    const isGlobal = new Set(globals.map((g) => g.userId));
    for (const p of posts) {
      const key = `${p.authorId}:${p.komunitasId}`;
      result.set(key, best.get(key) ?? (isGlobal.has(p.authorId) ? 'ADMIN' : null));
    }
    return result;
  }

  async listPosts(
    komunitasId: string | undefined,
    page = 1,
    pageSize = DEFAULT_PAGE_SIZE,
    actor: FeedActor
  ): Promise<PaginatedData<unknown>> {
    const currentUserId = actor.id;
    if (komunitasId && !actor.globalRole) this.assertActiveMember(actor, komunitasId);
    // Tanpa komunitasId: admin global melihat semua komunitas; selain itu hanya komunitas tempat aktor anggota aktif.
    // Admin Wilayah (dengan regionScope) hanya melihat komunitas sewilayah; tanpa regionScope 403; Super Admin tanpa batas.
    if (komunitasId && actor.globalRole) await assertAdminRegionForKomunitas(this.prisma, actor, komunitasId);
    const regionScope = !komunitasId && actor.globalRole ? await adminRegionScopeFilter(this.prisma, actor) : null;
    const scope = komunitasId
      ? { komunitasId }
      : actor.globalRole
        ? regionScope
          ? { komunitas: { kecamatan: ilikeEquals(regionScope) } }
          : {}
        : { komunitasId: { in: actor.memberships.map((m) => m.komunitasId) } };
    const where = { status: 'APPROVED' as const, ...scope };

    const [total, posts] = await Promise.all([
      this.prisma.communityPost.count({ where }),
      this.prisma.communityPost.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        // Sematan di atas (yang terbaru disematkan paling atas), lalu menurut waktu buat. Berlaku lintas halaman.
        orderBy: [{ pinnedAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        include: {
          author: { select: { id: true, name: true, avatarUrl: true } },
          komunitas: { select: { name: true } },
          // RGA03: hitung komentar yang tampil di detail (disetujui, belum dihapus), bukan semua baris.
          _count: { select: { comments: { where: { status: 'APPROVED', isDeleted: false } } } },
          likes: currentUserId ? { where: { userId: currentUserId }, select: { id: true } } : false
        }
      })
    ]);

    const roles = await this.authorRoles(posts);

    return {
      items: posts.map((p) => ({
        id: p.id,
        postType: p.postType,
        authorRole: roles.get(`${p.authorId}:${p.komunitasId}`) ?? null,
        komunitasId: p.komunitasId,
        komunitasName: p.komunitas?.name ?? null,
        author: p.author,
        content: p.content,
        mediaUrls: p.mediaUrls,
        likeCount: p.likeCount,
        commentCount: p._count.comments,
        isLiked: currentUserId ? p.likes.length > 0 : false,
        isPinned: p.pinnedAt !== null,
        pinnedAt: p.pinnedAt,
        editedAt: p.editedAt,
        createdAt: p.createdAt
      })),
      total,
      page,
      pageSize
    };
  }

  /**
   * Sematkan / lepas sematan post. Hanya Pengurus komunitas post itu atau Admin yang berwenang atas wilayahnya.
   * Anggota biasa dan Petugas 403. Hanya post APPROVED; sematan dicatat di jejak audit komunitas.
   * Keputusan pemilik 12 Des No. 6: maksimal SATU post tersemat per komunitas. Menyematkan post baru otomatis melepas sematan lama
   * dalam transaksi yang sama; id yang dilepas disebut di respons (`unpinnedPostIds`) supaya FE bisa memberi tahu Pengurus.
   */
  async setPinned(postId: string, pinned: boolean, actor: FeedActor) {
    const post = await this.prisma.communityPost.findUnique({
      where: { id: postId },
      select: { id: true, komunitasId: true, status: true, pinnedAt: true, postType: true }
    });
    if (!post || post.status !== 'APPROVED') throw new NotFoundException('Post tidak ditemukan');
    // Keputusan pemilik 17 Des (5a, M13): hanya Pengumuman yang boleh disematkan; melepas sematan lama tetap boleh.
    if (pinned && post.postType !== 'PENGUMUMAN') throw new BadRequestException('Hanya Pengumuman yang dapat disematkan');
    if (!post.komunitasId) throw new BadRequestException('Post ini tidak berada di komunitas mana pun');
    const komunitasId = post.komunitasId;
    if (actor.globalRole) {
      await assertAdminRegionForKomunitas(this.prisma, actor, komunitasId);
    } else if (!actor.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS')) {
      throw new ForbiddenException('Hanya Pengurus komunitas ini atau Admin yang dapat menyematkan post');
    }
    if ((post.pinnedAt !== null) === pinned) {
      // Sudah tersemat dan satu-satunya? Data lama bisa punya lebih dari satu; tidak diubah tanpa permintaan sematkan baru.
      return { id: post.id, isPinned: pinned, pinnedAt: post.pinnedAt, unpinnedPostIds: [] as string[] };
    }

    return this.prisma.$transaction(async (tx) => {
      // Kunci per komunitas: dua penyematan bersamaan tidak boleh sama-sama lolos dan meninggalkan dua post tersemat.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'feed-pin:' + komunitasId})::bigint)`;
      const unpinnedPostIds: string[] = [];
      if (pinned) {
        const others = await tx.communityPost.findMany({
          where: { komunitasId, pinnedAt: { not: null }, id: { not: postId } },
          select: { id: true }
        });
        for (const other of others) {
          await tx.communityPost.update({ where: { id: other.id }, data: { pinnedAt: null, pinnedById: null } });
          await tx.auditLog.create({
            data: {
              actorId: actor.id,
              action: 'POST_UNPINNED',
              entityType: 'CommunityPost',
              entityId: other.id,
              komunitasId,
              diff: { komunitasId, replacedByPostId: postId }
            }
          });
          unpinnedPostIds.push(other.id);
        }
      }
      const row = await tx.communityPost.update({
        where: { id: postId },
        data: pinned ? { pinnedAt: new Date(), pinnedById: actor.id } : { pinnedAt: null, pinnedById: null },
        select: { id: true, pinnedAt: true }
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: pinned ? 'POST_PINNED' : 'POST_UNPINNED',
          entityType: 'CommunityPost',
          entityId: postId,
          komunitasId,
          diff: { komunitasId }
        }
      });
      return { id: row.id, isPinned: row.pinnedAt !== null, pinnedAt: row.pinnedAt, unpinnedPostIds };
    });
  }

  // ---------- Sembunyikan / tampilkan kembali (Pengurus, keputusan pemilik 12 Des No. 6) ----------

  private assertPengurusOf(actor: FeedActor, komunitasId: string | null) {
    if (!komunitasId || !actor.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS')) {
      throw new ForbiddenException('Hanya Pengurus komunitas ini yang dapat menyembunyikan atau menampilkan kembali konten');
    }
  }

  private async isGlobalAdminUser(userId: string | null): Promise<boolean> {
    if (!userId) return false;
    return (await this.prisma.globalRoleAssignment.count({ where: { userId } })) > 0;
  }

  /** Setelah commit; kegagalan notifikasi hanya dicatat. */
  private async notifyAuthor(userId: string, actorId: string, title: string, body: string, metadata: Record<string, unknown>) {
    if (!this.notifications || userId === actorId) return;
    try {
      await this.notifications.notify(userId, 'MODERATION', title, body, metadata);
    } catch (err) {
      this.logger.error(`Gagal mengirim notifikasi moderasi: ${(err as Error).message}`);
    }
  }

  /**
   * Pengurus menyembunyikan post di komunitasnya (status REMOVED, alasan wajib). Hapus permanen dan antrean laporan tetap Admin.
   * Post yang tersemat otomatis dilepas sematannya. Penulis diberi tahu.
   */
  async hidePost(postId: string, reason: string, actor: FeedActor) {
    const post = await this.prisma.communityPost.findUnique({
      where: { id: postId },
      select: { id: true, komunitasId: true, authorId: true, status: true, pinnedAt: true }
    });
    if (!post || post.status !== 'APPROVED') throw new NotFoundException('Post tidak ditemukan');
    this.assertPengurusOf(actor, post.komunitasId);
    const why = reason.trim();
    if (why.length < 5) throw new BadRequestException('Alasan minimal 5 karakter');
    const at = new Date();
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.communityPost.updateMany({
        where: { id: postId, status: 'APPROVED' },
        data: { status: 'REMOVED', moderatedById: actor.id, moderatedAt: at, moderationReason: why, pinnedAt: null, pinnedById: null }
      });
      if (claimed.count !== 1) throw new ConflictException('Post ini sudah disembunyikan');
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'FEED_POST_HIDDEN',
          entityType: 'CommunityPost',
          entityId: postId,
          komunitasId: post.komunitasId,
          diff: { reason: why, wasPinned: post.pinnedAt !== null, authorId: post.authorId }
        }
      });
    });
    await this.notifyAuthor(
      post.authorId,
      actor.id,
      'Postingan Anda disembunyikan',
      `Pengurus menyembunyikan postingan Anda. Alasan: ${why}`,
      { postId, komunitasId: post.komunitasId }
    );
    return { id: postId, status: 'REMOVED' as const, hidden: true as const, moderationReason: why, moderatedAt: at };
  }

  /** Tampilkan kembali post yang disembunyikan Pengurus. Post yang dihapus penulis atau disembunyikan Admin tidak bisa dipulihkan Pengurus. */
  async unhidePost(postId: string, actor: FeedActor) {
    const post = await this.prisma.communityPost.findUnique({
      where: { id: postId },
      select: { id: true, komunitasId: true, authorId: true, status: true, moderatedById: true, moderationReason: true }
    });
    if (!post || post.status !== 'REMOVED' || !post.moderatedById) throw new NotFoundException('Post yang disembunyikan tidak ditemukan');
    this.assertPengurusOf(actor, post.komunitasId);
    if (await this.isGlobalAdminUser(post.moderatedById)) {
      throw new ForbiddenException('Post ini disembunyikan Admin. Hanya Admin yang dapat menampilkannya kembali');
    }
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.communityPost.updateMany({
        where: { id: postId, status: 'REMOVED' },
        data: { status: 'APPROVED', moderatedById: null, moderatedAt: null, moderationReason: null }
      });
      if (claimed.count !== 1) throw new ConflictException('Post ini sudah ditampilkan kembali');
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'FEED_POST_UNHIDDEN',
          entityType: 'CommunityPost',
          entityId: postId,
          komunitasId: post.komunitasId,
          diff: { previousReason: post.moderationReason }
        }
      });
    });
    return { id: postId, status: 'APPROVED' as const, hidden: false as const };
  }

  private async loadCommentForModeration(commentId: string) {
    const comment = await this.prisma.postComment.findUnique({
      where: { id: commentId },
      select: {
        id: true,
        postId: true,
        authorId: true,
        status: true,
        isDeleted: true,
        moderatedById: true,
        moderationReason: true,
        post: { select: { komunitasId: true } }
      }
    });
    if (!comment) throw new NotFoundException('Komentar tidak ditemukan');
    return comment;
  }

  /** Pengurus menyembunyikan komentar di komunitasnya (status REMOVED, alasan wajib). Penulis diberi tahu. */
  async hideComment(commentId: string, reason: string, actor: FeedActor) {
    const comment = await this.loadCommentForModeration(commentId);
    this.assertPengurusOf(actor, comment.post.komunitasId);
    if (comment.isDeleted || comment.status !== 'APPROVED') throw new NotFoundException('Komentar tidak ditemukan');
    const why = reason.trim();
    if (why.length < 5) throw new BadRequestException('Alasan minimal 5 karakter');
    const at = new Date();
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.postComment.updateMany({
        where: { id: commentId, status: 'APPROVED', isDeleted: false },
        data: { status: 'REMOVED', moderationReason: why, moderatedById: actor.id, moderatedAt: at }
      });
      if (claimed.count !== 1) throw new ConflictException('Komentar ini sudah disembunyikan');
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'FEED_COMMENT_HIDDEN',
          entityType: 'PostComment',
          entityId: commentId,
          komunitasId: comment.post.komunitasId,
          diff: { reason: why, postId: comment.postId, authorId: comment.authorId }
        }
      });
    });
    await this.notifyAuthor(
      comment.authorId,
      actor.id,
      'Komentar Anda disembunyikan',
      `Pengurus menyembunyikan komentar Anda. Alasan: ${why}`,
      { postId: comment.postId, commentId, komunitasId: comment.post.komunitasId }
    );
    return { id: commentId, status: 'REMOVED' as const, hidden: true as const, moderationReason: why, moderatedAt: at };
  }

  /** Tampilkan kembali komentar yang disembunyikan Pengurus. Yang disembunyikan lewat antrean laporan Admin tidak dapat dipulihkan Pengurus. */
  async unhideComment(commentId: string, actor: FeedActor) {
    const comment = await this.loadCommentForModeration(commentId);
    // Admin A4: Admin (sewilayah) boleh memulihkan komentar apa pun yang berstatus REMOVED, termasuk yang disembunyikan lewat antrean laporan.
    const byAdmin = !!actor.globalRole;
    if (byAdmin) {
      if (comment.post.komunitasId) await assertAdminRegionForKomunitas(this.prisma, actor as AuthUser, comment.post.komunitasId);
      if (comment.status !== 'REMOVED') throw new NotFoundException('Komentar yang disembunyikan tidak ditemukan');
    } else {
      this.assertPengurusOf(actor, comment.post.komunitasId);
      if (comment.status !== 'REMOVED' || !comment.moderatedById) {
        throw new NotFoundException('Komentar yang disembunyikan Pengurus tidak ditemukan');
      }
      if (await this.isGlobalAdminUser(comment.moderatedById)) {
        throw new ForbiddenException('Komentar ini disembunyikan Admin. Hanya Admin yang dapat menampilkannya kembali');
      }
    }
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.postComment.updateMany({
        where: { id: commentId, status: 'REMOVED' },
        data: { status: 'APPROVED', moderationReason: null, moderatedById: null, moderatedAt: null }
      });
      if (claimed.count !== 1) throw new ConflictException('Komentar ini sudah ditampilkan kembali');
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'FEED_COMMENT_UNHIDDEN',
          entityType: 'PostComment',
          entityId: commentId,
          komunitasId: comment.post.komunitasId,
          diff: { previousReason: comment.moderationReason, postId: comment.postId, ...(byAdmin ? { byAdmin: true } : {}) }
        }
      });
    });
    // N5: penulis diberi tahu komentarnya ditampilkan kembali.
    await this.notifyAuthor(
      comment.authorId,
      actor.id,
      'Komentar Anda ditampilkan kembali',
      byAdmin ? 'Moderator menampilkan kembali komentar Anda.' : 'Pengurus menampilkan kembali komentar Anda.',
      { postId: comment.postId, commentId, komunitasId: comment.post.komunitasId }
    );
    return { id: commentId, status: 'APPROVED' as const, hidden: false as const };
  }

  /** Daftar post dan komentar yang sedang disembunyikan di komunitas (untuk menampilkan kembali). Hanya Pengurus komunitas itu. */
  async listHidden(komunitasId: string, actor: FeedActor) {
    this.assertPengurusOf(actor, komunitasId);
    const [posts, comments] = await Promise.all([
      this.prisma.communityPost.findMany({
        where: { komunitasId, status: 'REMOVED', moderatedById: { not: null } },
        orderBy: { moderatedAt: 'desc' },
        take: 100,
        select: {
          id: true,
          content: true,
          moderationReason: true,
          moderatedAt: true,
          moderatedById: true,
          author: { select: { id: true, name: true } }
        }
      }),
      this.prisma.postComment.findMany({
        where: { post: { komunitasId }, status: 'REMOVED', moderatedById: { not: null } },
        orderBy: { moderatedAt: 'desc' },
        take: 100,
        select: {
          id: true,
          postId: true,
          content: true,
          moderationReason: true,
          moderatedAt: true,
          moderatedById: true,
          author: { select: { id: true, name: true } }
        }
      })
    ]);
    const adminIds = new Set(
      (
        await this.prisma.globalRoleAssignment.findMany({
          where: { userId: { in: [...new Set([...posts, ...comments].map((r) => r.moderatedById).filter((x): x is string => !!x))] } },
          select: { userId: true }
        })
      ).map((g) => g.userId)
    );
    const excerpt = (t: string) => (t.length > 140 ? `${t.slice(0, 140)}...` : t);
    return {
      posts: posts.map((p) => ({
        id: p.id,
        excerpt: excerpt(p.content),
        author: p.author,
        reason: p.moderationReason,
        hiddenAt: p.moderatedAt,
        canUnhide: !adminIds.has(p.moderatedById as string)
      })),
      comments: comments.map((c) => ({
        id: c.id,
        postId: c.postId,
        excerpt: excerpt(c.content),
        author: c.author,
        reason: c.moderationReason,
        hiddenAt: c.moderatedAt,
        canUnhide: !adminIds.has(c.moderatedById as string)
      }))
    };
  }

  async createPost(actor: FeedActor, dto: CreatePostDto) {
    if (!dto.komunitasId) throw new BadRequestException('Pilih komunitas untuk membagikan postingan');
    this.assertMediaUrls(dto.mediaUrls);
    const postType = dto.postType ?? 'KABAR_WARGA';
    // Keputusan pemilik 7 Des 2026: Pengumuman boleh dibuat Petugas, Pengurus komunitas itu, dan Admin.
    // Admin global (bukan anggota) hanya boleh memposting Pengumuman, dan hanya ke komunitas di wilayahnya.
    if (actor.globalRole && !actor.memberships.some((m) => m.komunitasId === dto.komunitasId)) {
      if (postType !== 'PENGUMUMAN') throw new ForbiddenException('Admin hanya dapat membuat Pengumuman di feed komunitas');
      await assertAdminRegionForKomunitas(this.prisma, actor, dto.komunitasId);
    } else {
      this.assertActiveMember(actor, dto.komunitasId);
      const bolehUmumkan = actor.memberships.some(
        (m) => m.komunitasId === dto.komunitasId && (m.role === 'PENGURUS' || m.role === 'PETUGAS')
      );
      if (postType === 'PENGUMUMAN' && !bolehUmumkan && !actor.globalRole) {
        throw new ForbiddenException('Hanya Petugas, Pengurus, atau Admin yang dapat membuat Pengumuman');
      }
    }
    return this.prisma.communityPost.create({
      data: {
        komunitasId: dto.komunitasId,
        authorId: actor.id,
        content: dto.content,
        mediaUrls: dto.mediaUrls ?? [],
        postType
      }
    });
  }

  async updatePost(postId: string, actor: FeedActor, dto: { content?: string; mediaUrls?: string[] }) {
    const post = await this.loadAccessiblePost(postId, actor, 'write');
    if (post.authorId !== actor.id) throw new ForbiddenException('Anda hanya bisa mengubah postingan milik sendiri');
    this.assertMediaUrls(dto.mediaUrls);
    const changed = dto.content !== undefined || dto.mediaUrls !== undefined;
    return this.prisma.communityPost.update({
      where: { id: postId },
      data: {
        ...(dto.content !== undefined ? { content: dto.content } : {}),
        ...(dto.mediaUrls !== undefined ? { mediaUrls: dto.mediaUrls } : {}),
        // Keputusan tim No. 35: catat waktu edit isi post terpisah dari updatedAt (yang ikut berubah saat disukai).
        ...(changed ? { editedAt: new Date() } : {})
      }
    });
  }

  /** Author-initiated removal — soft (status REMOVED) so comments/likes stay intact and it
   * simply drops out of the APPROVED-only feed. */
  async deletePostByAuthor(postId: string, authorId: string) {
    // Menghapus milik sendiri tetap boleh setelah keluar dari komunitas; post yang sudah tidak APPROVED tidak terjangkau (B36).
    const post = await this.prisma.communityPost.findUnique({ where: { id: postId }, select: { id: true, authorId: true, status: true } });
    if (!post || post.status !== 'APPROVED') throw new NotFoundException('Postingan tidak ditemukan');
    if (post.authorId !== authorId) throw new ForbiddenException('Anda hanya bisa mengubah postingan milik sendiri');
    await this.prisma.communityPost.update({ where: { id: postId }, data: { status: 'REMOVED' } });
    return { removed: true };
  }

  async getPostDetail(id: string, actor: FeedActor) {
    await this.loadAccessiblePost(id, actor, 'read');
    const currentUserId = actor.id;
    const commentLikeInclude = currentUserId ? { where: { userId: currentUserId }, select: { id: true } as const } : false;

    const post = await this.prisma.communityPost.findUnique({
      where: { id },
      include: {
        author: { select: { id: true, name: true, avatarUrl: true } },
        komunitas: { select: { name: true } },
        comments: {
          // APPROVED tampil penuh; REMOVED (disembunyikan pengelola) tampil sebagai placeholder tanpa isi. PENDING tidak dikirim.
          where: { status: { in: ['APPROVED', 'REMOVED'] }, parentId: null },
          orderBy: { createdAt: 'asc' },
          include: {
            author: { select: { id: true, name: true, avatarUrl: true } },
            likes: commentLikeInclude,
            replies: {
              where: { status: { in: ['APPROVED', 'REMOVED'] } },
              orderBy: { createdAt: 'asc' },
              include: { author: { select: { id: true, name: true, avatarUrl: true } }, likes: commentLikeInclude }
            }
          }
        },
        likes: currentUserId ? { where: { userId: currentUserId }, select: { id: true } } : false
      }
    });

    if (!post) {
      throw new NotFoundException('Post tidak ditemukan');
    }

    const { likes, komunitas, comments, ...rest } = post;
    const roles = await this.authorRoles([post]);
    const withCommentLike = <
      T extends { id: string; postId: string; parentId: string | null; createdAt: Date; status: string; likes: { id: string }[] | false }
    >(
      comment: T
    ) => {
      if (comment.status === 'REMOVED') {
        // Placeholder: tanpa isi, penulis, suka, atau alasan moderasi; hanya penanda posisi di utas.
        return {
          id: comment.id,
          postId: comment.postId,
          parentId: comment.parentId,
          createdAt: comment.createdAt,
          status: 'REMOVED' as const,
          isHidden: true as const,
          hiddenText: HIDDEN_COMMENT_TEXT
        };
      }
      const { likes: commentLikes, ...commentRest } = comment;
      return { ...commentRest, isHidden: false as const, isLiked: currentUserId ? (commentLikes as { id: string }[]).length > 0 : false };
    };
    const visibleCount = comments.reduce(
      (n, c) =>
        n + (c.status === 'APPROVED' && !c.isDeleted ? 1 : 0) + c.replies.filter((r) => r.status === 'APPROVED' && !r.isDeleted).length,
      0
    );
    const hiddenCount = comments.reduce(
      (n, c) => n + (c.status === 'REMOVED' ? 1 : 0) + c.replies.filter((r) => r.status === 'REMOVED').length,
      0
    );

    return {
      ...rest,
      komunitasName: komunitas?.name ?? null,
      isPinned: rest.pinnedAt !== null,
      authorRole: roles.get(`${post.authorId}:${post.komunitasId}`) ?? null,
      isLiked: currentUserId ? likes.length > 0 : false,
      commentCount: visibleCount,
      hiddenCommentCount: hiddenCount,
      comments: comments.map((comment) => ({
        ...withCommentLike(comment),
        replies: comment.replies.map((reply) => withCommentLike(reply))
      }))
    };
  }

  async addComment(postId: string, actor: FeedActor, dto: CreateCommentDto) {
    await this.loadAccessiblePost(postId, actor, 'write');
    const authorId = actor.id;

    let parentId = dto.parentId || null;
    if (parentId) {
      const parent = await this.prisma.postComment.findUnique({ where: { id: parentId }, select: { postId: true, parentId: true } });
      if (!parent || parent.postId !== postId) {
        throw new NotFoundException('Komentar induk tidak ditemukan');
      }
      // Flatten replies-to-replies under the root comment so the thread stays one level deep.
      parentId = parent.parentId ?? parentId;
    }

    return this.prisma.postComment.create({
      data: { postId, authorId, content: dto.content, parentId }
    });
  }

  private async ensureOwnComment(commentId: string, authorId: string) {
    const comment = await this.prisma.postComment.findUnique({
      where: { id: commentId },
      select: { id: true, authorId: true, postId: true, isDeleted: true }
    });
    if (!comment) {
      throw new NotFoundException('Komentar tidak ditemukan');
    }
    if (comment.authorId !== authorId) {
      throw new ForbiddenException('Anda tidak dapat mengubah komentar ini');
    }
    return comment;
  }

  async updateComment(commentId: string, actor: FeedActor, dto: UpdateCommentDto) {
    const comment = await this.ensureOwnComment(commentId, actor.id);
    await this.loadAccessiblePost(comment.postId, actor, 'write');
    if (comment.isDeleted) {
      throw new ForbiddenException('Komentar yang sudah dihapus tidak dapat diubah');
    }
    return this.prisma.postComment.update({
      where: { id: commentId },
      data: { content: dto.content, editedAt: new Date() }
    });
  }

  async deleteComment(commentId: string, authorId: string) {
    const comment = await this.ensureOwnComment(commentId, authorId);
    if (comment.isDeleted) {
      return { id: comment.id, isDeleted: true };
    }
    return this.prisma.postComment.update({
      where: { id: commentId },
      data: { content: '', isDeleted: true },
      select: { id: true, isDeleted: true }
    });
  }

  async toggleLike(postId: string, actor: FeedActor) {
    await this.loadAccessiblePost(postId, actor, 'write');
    const userId = actor.id;

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existingLike = await this.prisma.postLike.findUnique({
        where: { postId_userId: { postId, userId } },
        select: { id: true }
      });

      try {
        if (existingLike) {
          const result = await this.prisma.$transaction(async (tx) => {
            const deleted = await tx.postLike.deleteMany({ where: { id: existingLike.id, postId, userId } });
            if (deleted.count === 0) return null;
            const post = await tx.communityPost.update({
              where: { id: postId },
              data: { likeCount: { decrement: 1 } },
              select: { id: true, likeCount: true }
            });
            return { ...post, isLiked: false };
          });
          if (result) return result;
          continue;
        }

        const result = await this.prisma.$transaction(async (tx) => {
          await tx.postLike.create({ data: { postId, userId } });
          const post = await tx.communityPost.update({
            where: { id: postId },
            data: { likeCount: { increment: 1 } },
            select: { id: true, likeCount: true }
          });
          return { ...post, isLiked: true };
        });
        return result;
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if ((code === 'P2002' || code === 'P2034' || code === 'P2025') && attempt < 7) {
          continue;
        }
        throw err;
      }
    }

    const post = await this.prisma.communityPost.findUniqueOrThrow({
      where: { id: postId },
      select: { id: true, likeCount: true }
    });
    const liked = await this.prisma.postLike.findUnique({
      where: { postId_userId: { postId, userId } },
      select: { id: true }
    });
    return { ...post, isLiked: Boolean(liked) };
  }

  async toggleCommentLike(commentId: string, actor: FeedActor) {
    const comment = await this.prisma.postComment.findUnique({ where: { id: commentId }, select: { id: true, postId: true } });
    if (!comment) {
      throw new NotFoundException('Komentar tidak ditemukan');
    }
    await this.loadAccessiblePost(comment.postId, actor, 'write');
    const userId = actor.id;

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existingLike = await this.prisma.commentLike.findUnique({
        where: { commentId_userId: { commentId, userId } },
        select: { id: true }
      });

      try {
        if (existingLike) {
          const result = await this.prisma.$transaction(async (tx) => {
            const deleted = await tx.commentLike.deleteMany({ where: { id: existingLike.id, commentId, userId } });
            if (deleted.count === 0) return null;
            const updated = await tx.postComment.update({
              where: { id: commentId },
              data: { likeCount: { decrement: 1 } },
              select: { id: true, likeCount: true }
            });
            return { ...updated, isLiked: false };
          });
          if (result) return result;
          continue;
        }

        const result = await this.prisma.$transaction(async (tx) => {
          await tx.commentLike.create({ data: { commentId, userId } });
          const updated = await tx.postComment.update({
            where: { id: commentId },
            data: { likeCount: { increment: 1 } },
            select: { id: true, likeCount: true }
          });
          return { ...updated, isLiked: true };
        });
        return result;
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if ((code === 'P2002' || code === 'P2034' || code === 'P2025') && attempt < 7) {
          continue;
        }
        throw err;
      }
    }

    const updated = await this.prisma.postComment.findUniqueOrThrow({
      where: { id: commentId },
      select: { id: true, likeCount: true }
    });
    const liked = await this.prisma.commentLike.findUnique({
      where: { commentId_userId: { commentId, userId } },
      select: { id: true }
    });
    return { ...updated, isLiked: Boolean(liked) };
  }

  async reportPost(postId: string, actor: FeedActor, dto: ReportPostDto) {
    await this.loadAccessiblePost(postId, actor, 'read');
    return this.prisma.moderationQueueItem.create({
      data: {
        targetType: 'POST',
        targetId: postId,
        reportReason: dto.reason,
        reportedById: actor.id,
        status: 'PENDING'
      }
    });
  }

  /**
   * Admin A4-D8: laporan komentar masuk antrean moderasi (targetType COMMENT). Pelapor harus boleh membaca post induknya; komentar yang
   * sudah disembunyikan/dihapus dianggap tidak ada. Laporan PENDING ganda dari pelapor yang sama atas komentar yang sama dikembalikan apa adanya.
   */
  async reportComment(commentId: string, actor: FeedActor, dto: ReportPostDto) {
    const comment = await this.prisma.postComment.findUnique({
      where: { id: commentId },
      select: { id: true, postId: true, status: true, isDeleted: true }
    });
    if (!comment || comment.isDeleted || comment.status !== 'APPROVED') throw new NotFoundException('Komentar tidak ditemukan');
    await this.loadAccessiblePost(comment.postId, actor, 'read');
    const existing = await this.prisma.moderationQueueItem.findFirst({
      where: { targetType: 'COMMENT', targetId: commentId, reportedById: actor.id, status: 'PENDING' }
    });
    if (existing) return existing;
    return this.prisma.moderationQueueItem.create({
      data: { targetType: 'COMMENT', targetId: commentId, reportReason: dto.reason, reportedById: actor.id, status: 'PENDING' }
    });
  }

  async createRating(actor: FeedActor, dto: CreateRatingDto) {
    const komunitas = await this.prisma.komunitas.findUnique({ where: { id: dto.komunitasId }, select: { id: true } });
    if (!komunitas) {
      throw new NotFoundException('Komunitas tidak ditemukan');
    }
    // B39: hanya anggota aktif komunitas itu (tanpa pengecualian admin global) yang menilai.
    this.assertActiveMember(actor, dto.komunitasId);
    const authorId = actor.id;
    // One active rating per account per komunitas — a second submission updates the first
    // instead of stacking a duplicate review.
    const existing = await this.prisma.komunitasRating.findFirst({
      where: { komunitasId: dto.komunitasId, authorId },
      select: { id: true }
    });
    if (existing) {
      return this.prisma.komunitasRating.update({
        where: { id: existing.id },
        data: { score: dto.score, comment: dto.comment ?? null, createdAt: new Date() }
      });
    }
    return this.prisma.komunitasRating.create({
      data: { komunitasId: dto.komunitasId, authorId, score: dto.score, comment: dto.comment }
    });
  }

  async updateRating(id: string, actor: FeedActor, dto: CreateRatingDto) {
    const rating = await this.prisma.komunitasRating.findUnique({ where: { id }, select: { id: true, authorId: true, komunitasId: true } });
    if (!rating) throw new NotFoundException('Ulasan tidak ditemukan');
    if (rating.authorId !== actor.id) throw new ForbiddenException('Anda hanya bisa mengubah ulasan milik sendiri');
    this.assertActiveMember(actor, rating.komunitasId);
    return this.prisma.komunitasRating.update({ where: { id }, data: { score: dto.score, comment: dto.comment ?? null } });
  }

  async deleteRating(id: string, authorId: string) {
    const rating = await this.prisma.komunitasRating.findUnique({ where: { id }, select: { id: true, authorId: true } });
    if (!rating) throw new NotFoundException('Ulasan tidak ditemukan');
    if (rating.authorId !== authorId) throw new ForbiddenException('Anda hanya bisa menghapus ulasan milik sendiri');
    await this.prisma.komunitasRating.delete({ where: { id } });
    return { removed: true };
  }

  async listRatings(komunitasId: string, page = 1, pageSize = DEFAULT_PAGE_SIZE) {
    const where = { komunitasId };
    const [total, ratings, aggregate] = await Promise.all([
      this.prisma.komunitasRating.count({ where }),
      this.prisma.komunitasRating.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { createdAt: 'desc' },
        include: { author: { select: { id: true, name: true, avatarUrl: true } } }
      }),
      this.prisma.komunitasRating.aggregate({ where, _avg: { score: true } })
    ]);

    return {
      items: ratings,
      total,
      page,
      pageSize,
      averageScore: aggregate._avg.score ?? 0
    };
  }
}
