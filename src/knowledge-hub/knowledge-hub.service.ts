import { randomBytes } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { Prisma } from '@green-community/database';
import { SUPER_ADMIN_EMAIL } from '@green-community/types';
import type { AuthUser, KnowledgeContent, KnowledgeKind, PublicKnowledgeArticle, PublicKnowledgeListItem } from '@green-community/types';
import { komunitasInRegion, regionScopeForActor } from '../common/admin-wilayah';
import { adminReason, notifyPengurusAdminChange } from '../common/admin-ubah-data';
import { assertAdminRegionForKomunitas } from '../common/super-admin';
import { MediaService } from '../media/media.service';
import { PrismaService } from '../prisma/prisma.service';
import { CATALOG_REFERENCE_RENAMED, WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { CreateArticleDto } from './dto/create-article.dto';
import { ListArticlesQueryDto } from './dto/list-articles-query.dto';
import { PublishArticleDto } from './dto/publish-article.dto';
import { BulkArticleStatusDto, ReorderFaqItemDto } from './dto/bulk-article-status.dto';
import { SetStatusDto } from './dto/set-status.dto';
import { UpdateArticleDto } from './dto/update-article.dto';
import { buildSearchText, contentToPlainText, legacyBodyToContent, sanitizeContent } from './knowledge-blocks';
import { escapeLike, ilikeContains, ilikeEquals } from '../common/teks-like';

/** B10 + F3: segmen rute statis di controller knowledge-hub yang tidak boleh dipakai sebagai slug artikel. */
const RESERVED_SLUGS = new Set(['guide-codes', 'missing-guide-codes']);

function slugify(title: string): string {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const MAX_WORDS = 5;
const MAX_PAGE_SIZE = 50;

/** Kata kunci: dipisah spasi, huruf kecil, 2-50 karakter, maksimal 5 kata. */
export function searchWords(q: string | undefined): string[] {
  return (q ?? '')
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && w.length <= 50)
    .slice(0, MAX_WORDS);
}

/** Prisma `contains` tidak meng-escape wildcard LIKE: `%`, `_`, dan `\` dari pengguna harus dicari apa adanya. Implementasi di common/teks-like. */
export { escapeLike };

/** Field yang BOLEH dibaca tamu. Daftar putih eksplisit: field baru di tabel tidak otomatis ikut terkirim. */
const PUBLIC_SELECT = {
  slug: true,
  kind: true,
  title: true,
  summary: true,
  coverImageUrl: true,
  tags: true,
  publishedAt: true,
  content: true,
  body: true,
  wasteCodes: { select: { code: true } }
} satisfies Prisma.KnowledgeArticleSelect;

type PublicRow = Prisma.KnowledgeArticleGetPayload<{ select: typeof PUBLIC_SELECT }>;

/** Keputusan tim No. 86: pengguna yang sudah masuk menerima penanda `visibility` agar konten khusus anggota diberi label. API tamu tetap memakai PUBLIC_SELECT tanpa `visibility`. */
const MEMBER_SELECT = {
  ...PUBLIC_SELECT,
  visibility: true,
  authorId: true,
  komunitasId: true
} satisfies Prisma.KnowledgeArticleSelect;

type MemberRow = Prisma.KnowledgeArticleGetPayload<{ select: typeof MEMBER_SELECT }>;

/** Daftar admin: cukup untuk mengelola (id, status, visibilitas, komunitas, waktu). `content`/`body` dibaca hanya untuk potongan teks, tidak dikirim. */
const ADMIN_LIST_SELECT = {
  id: true,
  slug: true,
  kind: true,
  title: true,
  summary: true,
  coverImageUrl: true,
  tags: true,
  visibility: true,
  status: true,
  isPublished: true,
  komunitasId: true,
  authorId: true,
  publishedById: true,
  sortOrder: true,
  publishedAt: true,
  createdAt: true,
  updatedAt: true,
  content: true,
  body: true,
  wasteCodes: { select: { code: true } }
} satisfies Prisma.KnowledgeArticleSelect;

type AdminListRow = Prisma.KnowledgeArticleGetPayload<{ select: typeof ADMIN_LIST_SELECT }>;

const EXCERPT_LENGTH = 140;

/** Potongan teks untuk kartu daftar: paragraf pertama, dipotong 140 karakter. */
export function excerptOf(content: KnowledgeContent): string {
  const first = content.blocks.find((b) => b.type === 'paragraph');
  const text = first && first.type === 'paragraph' ? first.text : '';
  return text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH)}...` : text;
}

const PESAN_KONTEN_PUSAT = 'Konten pusat dan FAQ hanya dapat dikelola Super Admin. Admin Wilayah hanya dapat melihat.';

/** Kolom isi yang dibandingkan untuk jejak audit ubah konten (status dicatat terpisah). */
const KOLOM_JEJAK = [
  'title',
  'summary',
  'kind',
  'visibility',
  'komunitasId',
  'content',
  'body',
  'tags',
  'coverImageUrl',
  'imageUrls'
] as const;

@Injectable()
export class KnowledgeHubService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    private readonly catalog: WasteCatalogService
  ) {}

  private readonly logger = new Logger(KnowledgeHubService.name);

  /**
   * Nama katalog acuan berubah: teks pencarian artikel yang memakai kode itu (mengandung nama lama) dihitung ulang dari keadaan sekarang.
   * Kegagalan hanya dicatat; penggantian nama katalog tidak boleh ikut gagal.
   */
  @OnEvent(CATALOG_REFERENCE_RENAMED)
  async onCatalogReferenceRenamed(event: { sku: string }): Promise<void> {
    try {
      const links = await this.prisma.knowledgeArticleWasteCode.findMany({ where: { code: event.sku }, select: { articleId: true } });
      for (const { articleId } of links) {
        const row = await this.prisma.knowledgeArticle.findUnique({
          where: { id: articleId },
          include: { wasteCodes: { select: { code: true } } }
        });
        if (!row) continue;
        const names = await this.catalog.referenceNamesByCode(row.wasteCodes.map((c) => c.code));
        await this.prisma.knowledgeArticle.update({
          where: { id: articleId },
          data: {
            searchText: buildSearchText({
              title: row.title,
              summary: row.summary,
              content: this.contentOf(row),
              tags: row.tags,
              codeNames: [...names.values()]
            })
          }
        });
      }
    } catch (err) {
      this.logger.error(`Gagal menghitung ulang teks pencarian untuk kode ${event.sku}: ${(err as Error).message}`);
    }
  }

  // ===================== Pembacaan tamu (tanpa login) =====================

  /** Hanya TAYANG + PUBLIK. Draft, arsip, dan Khusus anggota tidak pernah dipilih dari database. */
  private publicWhere(): Prisma.KnowledgeArticleWhereInput {
    return { status: 'TAYANG', visibility: 'PUBLIK' };
  }

  async publicList(query: ListArticlesQueryDto) {
    const where = this.listWhere(this.publicWhere(), query);
    const { page, pageSize } = this.paging(query);
    const [rows, total] = await Promise.all([
      this.prisma.knowledgeArticle.findMany({
        where,
        select: PUBLIC_SELECT,
        orderBy: this.orderBy(query),
        skip: (page - 1) * pageSize,
        take: pageSize
      }),
      this.prisma.knowledgeArticle.count({ where })
    ]);
    return { items: await this.toPublicList(rows, query.kind === 'FAQ'), total, page, pageSize };
  }

  async publicFindBySlug(slug: string): Promise<PublicKnowledgeArticle> {
    const row = await this.prisma.knowledgeArticle.findFirst({ where: { slug, ...this.publicWhere() }, select: PUBLIC_SELECT });
    if (!row) throw new NotFoundException('Konten tidak ditemukan');
    return (await this.toPublic([row]))[0];
  }

  /** Mengambil nama kode dari katalog acuan, dilengkapi katalog komunitas bila belum ditemukan. */
  private async namesByCodes(codes: string[], komunitasId?: string | null): Promise<Map<string, string>> {
    const unique = [...new Set(codes.map((c) => c.trim()).filter(Boolean))];
    if (unique.length === 0) return new Map();
    const names = await this.catalog.referenceNamesByCode(unique);
    const missing = unique.filter((c) => !names.has(c));
    if (missing.length > 0) {
      const ownRows = await this.prisma.wasteCatalogItem.findMany({
        where: {
          sku: { in: missing },
          ...(komunitasId ? { komunitasId } : {})
        },
        select: { sku: true, name: true }
      });
      for (const row of ownRows) {
        if (!names.has(row.sku)) names.set(row.sku, row.name);
      }
    }
    return names;
  }

  private async toPublic(rows: PublicRow[]): Promise<PublicKnowledgeArticle[]> {
    const names = await this.namesByCodes(rows.flatMap((r) => r.wasteCodes.map((c) => c.code)));
    return rows.map((r) => ({
      slug: r.slug,
      kind: r.kind as KnowledgeKind,
      title: r.title,
      summary: r.summary,
      coverImageUrl: r.coverImageUrl,
      tags: r.tags,
      publishedAt: r.publishedAt ? r.publishedAt.toISOString() : null,
      content: this.contentOf(r),
      wasteTypes: r.wasteCodes.map((c) => ({ code: c.code, name: names.get(c.code) ?? c.code }))
    }));
  }

  /**
   * Bentuk daftar untuk tamu dan anggota: daftar putih tanpa isi penuh (`content`/`body` hanya dibaca untuk `excerpt`). Jawaban FAQ ikut
   * (`withContent`) karena akordeon FAQ menampilkannya langsung; jumlahnya dibatasi `MAX_PAGE_SIZE`.
   */
  private async toPublicList(rows: PublicRow[], withContent: boolean) {
    const names = await this.namesByCodes(rows.flatMap((r) => r.wasteCodes.map((c) => c.code)));
    return rows.map((r) => {
      const content = this.contentOf(r);
      return {
        slug: r.slug,
        kind: r.kind as KnowledgeKind,
        title: r.title,
        summary: r.summary,
        excerpt: excerptOf(content),
        coverImageUrl: r.coverImageUrl,
        tags: r.tags,
        publishedAt: r.publishedAt ? r.publishedAt.toISOString() : null,
        wasteTypes: r.wasteCodes.map((c) => ({ code: c.code, name: names.get(c.code) ?? c.code })),
        ...(withContent ? { content } : {})
      } satisfies PublicKnowledgeListItem;
    });
  }

  private async toAdminList(rows: AdminListRow[]) {
    const names = await this.namesByCodes(rows.flatMap((r) => r.wasteCodes.map((c) => c.code)));
    return rows.map(({ content, body, wasteCodes, ...r }) => ({
      ...r,
      excerpt: excerptOf(this.contentOf({ content, body })),
      wasteTypes: wasteCodes.map((c) => ({ code: c.code, name: names.get(c.code) ?? c.code }))
    }));
  }

  /** Konten lama (hanya `body`) menjadi satu blok paragraf di memori; `body` tidak diubah. */
  private contentOf(row: { content: Prisma.JsonValue | null; body: string }): KnowledgeContent {
    return row.content ? (row.content as unknown as KnowledgeContent) : legacyBodyToContent(row.body);
  }

  // ===================== Pembacaan pengguna login =====================

  /** TAYANG + (PUBLIK, atau KHUSUS_ANGGOTA bagi yang punya keanggotaan aktif; bila ada komunitas pemilik, hanya anggota komunitas itu). */
  private memberWhere(user: AuthUser): Prisma.KnowledgeArticleWhereInput {
    if (user.globalRole) return { status: 'TAYANG' };
    const komunitasIds = [...new Set(user.memberships.map((m) => m.komunitasId))];
    const hasMembership = komunitasIds.length > 0;
    return {
      status: 'TAYANG',
      OR: [
        { visibility: 'PUBLIK' },
        ...(hasMembership
          ? [
              { visibility: 'KHUSUS_ANGGOTA' as const, komunitasId: null },
              { visibility: 'KHUSUS_ANGGOTA' as const, komunitasId: { in: komunitasIds } }
            ]
          : [])
      ]
    };
  }

  private paging(query: ListArticlesQueryDto) {
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = Math.min(query.pageSize && query.pageSize > 0 ? query.pageSize : 20, MAX_PAGE_SIZE);
    return { page, pageSize };
  }

  private orderBy(query: ListArticlesQueryDto): Prisma.KnowledgeArticleOrderByWithRelationInput[] {
    return query.kind === 'FAQ' ? [{ sortOrder: 'asc' }, { createdAt: 'asc' }] : [{ createdAt: 'desc' }];
  }

  /**
   * Menambahkan filter jenis, tag, dan pencarian (semua kata harus ada di kolom teks pencarian).
   * Kueri yang tidak kosong tetapi tanpa kata sah (mis. 1 huruf) mengembalikan HASIL KOSONG, bukan semua konten (PR3-FIX, SEMENTARA).
   */
  private listWhere(base: Prisma.KnowledgeArticleWhereInput, query: ListArticlesQueryDto): Prisma.KnowledgeArticleWhereInput {
    const raw = (query.q || query.search || '').trim();
    const words = searchWords(raw);
    return {
      AND: [
        base,
        ...(query.kind ? [{ kind: query.kind }] : []),
        ...(query.tag ? [{ tags: { has: query.tag } }] : []),
        ...(query.kode ? [{ wasteCodes: { some: { code: query.kode } } }] : []),
        ...(raw && words.length === 0 ? [{ id: { in: [] as string[] } }] : []),
        ...words.map((w) => ({ searchText: ilikeContains(w) }))
      ]
    };
  }

  private pengurusKomunitasIds(user: AuthUser): string[] {
    return [...new Set(user.memberships.filter((m) => m.role === 'PENGURUS').map((m) => m.komunitasId))];
  }

  /**
   * Status konten yang boleh dibuka Pengurus di komunitasnya. Draft Pengurus lain tetap tersembunyi, tetapi draft buatan Admin terlihat:
   * Admin tidak bisa mengubah konten komunitas (A4-D6), jadi hanya Pengurus yang dapat melanjutkan dan menayangkannya.
   */
  private async bolehDilihatPengurus(user: AuthUser): Promise<Prisma.KnowledgeArticleWhereInput[]> {
    const admin = await this.prisma.user.findMany({
      where: { OR: [{ globalRoles: { some: {} } }, { email: ilikeEquals(SUPER_ADMIN_EMAIL) }] },
      select: { id: true }
    });
    return [
      { status: { not: 'DRAFT' } },
      { status: 'DRAFT', authorId: null },
      { status: 'DRAFT', authorId: { in: [user.id, ...admin.map((a) => a.id)] } }
    ];
  }

  private assertCanManage(actor: AuthUser | null | undefined): { isAdmin: boolean; komunitasIds: string[] } {
    // G1 (PDF Ilham 7): permintaan tanpa pengguna aktif TIDAK pernah dianggap admin.
    if (!actor) {
      throw new ForbiddenException('Hanya Pengurus komunitas atau admin yang dapat mengelola konten Pengetahuan');
    }
    if (actor.globalRole) return { isAdmin: true, komunitasIds: [] };
    const komunitasIds = this.pengurusKomunitasIds(actor);
    if (komunitasIds.length === 0) {
      throw new ForbiddenException('Hanya Pengurus komunitas atau admin yang dapat mengelola konten Pengetahuan');
    }
    return { isAdmin: false, komunitasIds };
  }

  private async assertCanEditArticle(existing: { komunitasId: string | null }, actor: AuthUser | null | undefined) {
    const scope = this.assertCanManage(actor);
    if (!scope.isAdmin && (!existing.komunitasId || !scope.komunitasIds.includes(existing.komunitasId))) {
      throw new ForbiddenException('Anda hanya dapat mengelola konten milik komunitas Anda sendiri');
    }
    // Admin A4: Admin Wilayah hanya menyentuh konten komunitas sewilayahnya; konten pusat baca saja; tanpa wilayah 403.
    if (scope.isAdmin && actor) await this.assertAdminOwner(actor, existing.komunitasId);
    return scope;
  }

  /** Pagar pemilik untuk Admin: konten komunitas harus sewilayah, konten pusat (termasuk FAQ) hanya Super Admin (sama seperti hadiah dan event Global). */
  private async assertAdminOwner(actor: AuthUser, komunitasId: string | null | undefined): Promise<void> {
    const region = await regionScopeForActor(this.prisma, actor.id);
    if (komunitasId) await assertAdminRegionForKomunitas(this.prisma, actor, komunitasId);
    else if (region) throw new ForbiddenException(PESAN_KONTEN_PUSAT);
  }

  /** Jejak audit untuk perubahan konten oleh Admin (dibuat, diubah, ditayangkan, dikembalikan ke draf, diarsipkan). */
  private async recordAdminChange(
    article: { id: string; title: string; kind: string; komunitasId: string | null },
    actor: AuthUser,
    action: string,
    diff: Record<string, unknown>
  ): Promise<void> {
    if (!actor.globalRole) return;
    await this.prisma.auditLog.create({
      data: {
        actorId: actor.id,
        action,
        entityType: 'KnowledgeArticle',
        entityId: article.id,
        komunitasId: article.komunitasId,
        diff: { title: article.title, kind: article.kind, ...diff, byAdmin: true } as never
      }
    });
  }

  /** Admin A4: filter wilayah untuk Admin Wilayah (konten pusat + konten komunitas sewilayah); null = tanpa batas. */
  private async adminRegionWhere(user: AuthUser): Promise<Prisma.KnowledgeArticleWhereInput | null> {
    const region = await regionScopeForActor(this.prisma, user.id);
    return region ? { OR: [{ komunitasId: null }, { komunitas: komunitasInRegion(region) }] } : null;
  }

  /** Admin A4: filter pemilik (`owner`) dan komunitas (`komunitasId`) untuk daftar kelola. */
  private ownerWhere(query: ListArticlesQueryDto): Prisma.KnowledgeArticleWhereInput[] {
    return [
      ...(query.owner === 'PUSAT' ? [{ komunitasId: null }] : []),
      ...(query.owner === 'KOMUNITAS' ? [{ komunitasId: { not: null } }] : []),
      ...(query.komunitasId ? [{ komunitasId: query.komunitasId }] : [])
    ];
  }

  async list(query: ListArticlesQueryDto, user: AuthUser) {
    const { page, pageSize } = this.paging(query);
    const orderBy = this.orderBy(query);
    const skip = (page - 1) * pageSize;
    if (user.globalRole && query.includeUnpublished) {
      // Admin yang mengelola: draft/arsip ikut, bentuk ringan tetapi lengkap untuk kelola (isi penuh lewat detail).
      const regionWhere = await this.adminRegionWhere(user);
      if (query.komunitasId) await assertAdminRegionForKomunitas(this.prisma, user, query.komunitasId);
      const where = this.listWhere(
        { AND: [query.status ? { status: query.status } : {}, ...(regionWhere ? [regionWhere] : []), ...this.ownerWhere(query)] },
        query
      );
      const [rows, total] = await Promise.all([
        this.prisma.knowledgeArticle.findMany({ where, select: ADMIN_LIST_SELECT, orderBy, skip, take: pageSize }),
        this.prisma.knowledgeArticle.count({ where })
      ]);
      return { items: await this.toAdminList(rows), total, page, pageSize };
    }
    const pengurusIds = this.pengurusKomunitasIds(user);
    if (query.includeUnpublished && pengurusIds.length > 0) {
      // PDF Ilham 7 & 7.1 (F3): pengurus mengelola konten komunitasnya; draft hanya terlihat penulis dan admin,
      // kecuali draft buatan Admin (lihat `bolehDilihatPengurus`).
      const base: Prisma.KnowledgeArticleWhereInput = {
        komunitasId: { in: pengurusIds },
        ...(query.status ? { status: query.status } : {}),
        OR: await this.bolehDilihatPengurus(user)
      };
      const where = this.listWhere(base, query);
      const [rows, total] = await Promise.all([
        this.prisma.knowledgeArticle.findMany({ where, select: ADMIN_LIST_SELECT, orderBy, skip, take: pageSize }),
        this.prisma.knowledgeArticle.count({ where })
      ]);
      return { items: await this.toAdminList(rows), total, page, pageSize };
    }
    // Selain itu (anggota, pengguna tanpa keanggotaan, admin yang hanya membaca): bentuk ringan + penanda `visibility` (keputusan tim No. 86).
    const regionWhere = user.globalRole ? await this.adminRegionWhere(user) : null;
    const where = this.listWhere(
      { AND: [this.memberWhere(user), ...(regionWhere ? [regionWhere] : []), ...this.ownerWhere(query)] },
      query
    );
    const [rows, total] = await Promise.all([
      this.prisma.knowledgeArticle.findMany({ where, select: MEMBER_SELECT, orderBy, skip, take: pageSize }),
      this.prisma.knowledgeArticle.count({ where })
    ]);
    return { items: await this.toMemberList(rows, query.kind === 'FAQ'), total, page, pageSize };
  }

  async findBySlug(slug: string, user: AuthUser) {
    // Admin boleh membuka draft/arsip (pratinjau, editor) dan menerima baris lengkap; pengurus boleh membuka konten komunitasnya
    // (draft hanya miliknya sendiri atau buatan Admin); pengguna lain hanya yang TAYANG dan boleh mereka baca. Selain itu 404 (bukan 403).
    if (user.globalRole) {
      const row = await this.prisma.knowledgeArticle.findFirst({ where: { slug }, include: { wasteCodes: { select: { code: true } } } });
      if (!row) throw new NotFoundException('Konten tidak ditemukan');
      await regionScopeForActor(this.prisma, user.id);
      if (row.komunitasId) await assertAdminRegionForKomunitas(this.prisma, user, row.komunitasId);
      return (await this.toArticles([row]))[0];
    }
    const pengurusIds = this.pengurusKomunitasIds(user);
    if (pengurusIds.length > 0) {
      const managed = await this.prisma.knowledgeArticle.findFirst({
        where: {
          slug,
          komunitasId: { in: pengurusIds },
          OR: await this.bolehDilihatPengurus(user)
        },
        include: { wasteCodes: { select: { code: true } } }
      });
      if (managed) return (await this.toArticles([managed]))[0];
    }
    const row = await this.prisma.knowledgeArticle.findFirst({ where: { slug, ...this.memberWhere(user) }, select: MEMBER_SELECT });
    if (!row) throw new NotFoundException('Konten tidak ditemukan');
    const [item] = await this.toPublic([row]);
    const authors = await this.authorNamesById([row.authorId]);
    return {
      ...item,
      visibility: row.visibility,
      authorName: row.authorId ? (authors.get(row.authorId) ?? null) : null,
      isPusat: row.komunitasId === null
    };
  }

  private async toMemberList(rows: MemberRow[], withContent: boolean) {
    const base = await this.toPublicList(rows, withContent);
    const authors = await this.authorNamesById(rows.map((r) => r.authorId));
    return base.map((item, idx) => {
      const authorId = rows[idx].authorId;
      return {
        ...item,
        visibility: rows[idx].visibility,
        authorName: authorId ? (authors.get(authorId) ?? null) : null,
        isPusat: rows[idx].komunitasId === null
      };
    });
  }

  /**
   * Nama penulis per id, satu kueri untuk seluruh baris. `authorId` tidak punya relasi Prisma. Pengguna yang dihapus atau
   * dianonimkan tidak dimasukkan (hasilnya null). Hanya `name` yang dibaca: email dan id tidak pernah dikirim ke anggota.
   */
  private async authorNamesById(ids: Array<string | null>): Promise<Map<string, string>> {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    if (unique.length === 0) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: unique }, deletedAt: null, anonymizedAt: null },
      select: { id: true, name: true }
    });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  /** Kode katalog yang punya Panduan TAYANG yang boleh dibaca pengguna ini (untuk tautan "Cara memilah"). */
  async guideCodes(user: AuthUser): Promise<{ codes: string[] }> {
    const rows = await this.prisma.knowledgeArticleWasteCode.findMany({
      where: { article: { AND: [this.memberWhere(user), { kind: 'PANDUAN' }] } },
      select: { code: true },
      distinct: ['code']
    });
    return { codes: rows.map((r) => r.code).sort() };
  }

  /** PDF Ilham 7.3 kanan (F3): daftar kode jenis katalog aktif komunitas yang belum punya Panduan tayang. */
  async missingGuideCodes(
    komunitasId: string | undefined,
    user: AuthUser
  ): Promise<{ komunitasId: string | null; items: Array<{ sku: string; name: string; category: string }> }> {
    const scope = this.assertCanManage(user);
    let targetKomunitasId: string | null;
    if (!scope.isAdmin) {
      if (komunitasId && !scope.komunitasIds.includes(komunitasId)) {
        throw new ForbiddenException('Anda tidak memiliki akses ke komunitas ini');
      }
      targetKomunitasId = komunitasId || scope.komunitasIds[0];
    } else {
      targetKomunitasId = komunitasId || null;
    }

    const [catalogItems, coveredRows] = await Promise.all([
      this.prisma.wasteCatalogItem.findMany({
        where: { komunitasId: targetKomunitasId, status: { not: 'ARCHIVED' } },
        select: { sku: true, name: true, category: true },
        orderBy: [{ category: 'asc' }, { sku: 'asc' }]
      }),
      this.prisma.knowledgeArticleWasteCode.findMany({
        where: {
          article: {
            kind: 'PANDUAN',
            status: 'TAYANG',
            OR: [{ komunitasId: null }, ...(targetKomunitasId ? [{ komunitasId: targetKomunitasId }] : [])]
          }
        },
        select: { code: true },
        distinct: ['code']
      })
    ]);

    const covered = new Set(coveredRows.map((r) => r.code));
    const items = catalogItems.filter((item) => !covered.has(item.sku));
    return { komunitasId: targetKomunitasId, items };
  }

  private async toArticles(rows: Prisma.KnowledgeArticleGetPayload<{ include: { wasteCodes: { select: { code: true } } } }>[]) {
    const names = await this.namesByCodes(rows.flatMap((r) => r.wasteCodes.map((c) => c.code)));
    return rows.map(({ searchText: _searchText, wasteCodes, ...r }) => ({
      ...r,
      content: this.contentOf(r),
      wasteTypes: wasteCodes.map((c) => ({ code: c.code, name: names.get(c.code) ?? c.code }))
    }));
  }

  // ===================== Penulisan (admin global & Pengurus komunitas) =====================

  private async resolveCodes(codes: string[] | undefined, komunitasId?: string | null): Promise<{ codes: string[]; names: string[] }> {
    const unique = [...new Set((codes ?? []).map((c) => c.trim()).filter(Boolean))];
    const names = await this.namesByCodes(unique, komunitasId);
    const unknown = unique.filter((c) => !names.has(c));
    if (unknown.length > 0) throw new BadRequestException(`Kode katalog tidak dikenal: ${unknown.join(', ')}`);
    return { codes: unique, names: unique.map((c) => names.get(c) as string) };
  }

  private async assertKomunitas(id: string | undefined): Promise<void> {
    if (!id) return;
    const k = await this.prisma.komunitas.findUnique({ where: { id }, select: { id: true } });
    if (!k) throw new BadRequestException('Komunitas pemilik tidak ditemukan');
  }

  private sanitize(content: Record<string, unknown>): KnowledgeContent {
    return sanitizeContent(content, { isOwnImageUrl: (url) => this.media.isOwnMediaUrl(url, 'knowledge-hub') });
  }

  /** Judul dipangkas; kosong atau hanya spasi ditolak (DTO sudah menolaknya, ini penjaga untuk pemanggil langsung). */
  private assertTitle(title: string): string {
    const trimmed = (title ?? '').trim();
    if (!trimmed) throw new BadRequestException('Judul wajib diisi');
    return trimmed;
  }

  /** Sampul dan daftar gambar hanya boleh media milik sistem (folder knowledge-hub). String kosong pada sampul = tanpa sampul (null). */
  private checkImages(
    cover: string | undefined,
    urls: string[] | undefined
  ): { cover: string | null | undefined; urls: string[] | undefined } {
    const own = (url: string) => this.media.isOwnMediaUrl(url, 'knowledge-hub');
    // `null` (klien lama) = lepas sampul, sama dengan string kosong; `imageUrls: null` = tidak diubah.
    const trimmedCover = cover === undefined ? undefined : (cover ?? '').trim() || null;
    if (trimmedCover && !own(trimmedCover))
      throw new BadRequestException('Gambar sampul harus berasal dari media sistem (unggah lewat editor)');
    if (urls?.some((u) => !own(u))) throw new BadRequestException('Daftar gambar harus berasal dari media sistem (unggah lewat editor)');
    return { cover: trimmedCover, urls: urls ?? undefined };
  }

  /** Slug paling kecil yang masih kosong: `dasar`, lalu `dasar-2`, `dasar-3`, dst. (menghindari RESERVED_SLUGS). */
  private async nextFreeSlug(baseSlug: string): Promise<string> {
    const taken = new Set<string>(RESERVED_SLUGS);
    for (const r of await this.prisma.knowledgeArticle.findMany({
      where: { slug: { startsWith: escapeLike(baseSlug) } },
      select: { slug: true }
    })) {
      taken.add(r.slug);
    }
    if (!taken.has(baseSlug)) return baseSlug;
    for (let n = 2; ; n += 1) if (!taken.has(`${baseSlug}-${n}`)) return `${baseSlug}-${n}`;
  }

  /**
   * Menyimpan dengan slug unik. Keunikan dijamin indeks unik `slug` di database; bila dua permintaan memilih slug yang sama sekaligus,
   * yang kalah mengulang dengan slug berikutnya (setelah beberapa kali: akhiran acak), bukan gagal dengan galat 500.
   */
  private async createWithUniqueSlug(baseSlug: string, build: (slug: string) => Prisma.KnowledgeArticleCreateInput) {
    let slug = await this.nextFreeSlug(baseSlug);
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.prisma.knowledgeArticle.create({ data: build(slug), include: { wasteCodes: { select: { code: true } } } });
      } catch (err) {
        const target = err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002' ? err.meta?.target : undefined;
        const slugConflict = Array.isArray(target) ? target.includes('slug') : typeof target === 'string' && target.includes('slug');
        if (!slugConflict) throw err;
        if (attempt >= 9) throw new ConflictException('Tidak bisa membuat alamat (slug) unik, coba lagi');
        slug = attempt < 4 ? await this.nextFreeSlug(baseSlug) : `${baseSlug}-${randomBytes(3).toString('hex')}`;
      }
    }
  }

  async create(dto: CreateArticleDto, actor: AuthUser) {
    const scope = this.assertCanManage(actor);
    const kind = dto.kind ?? 'ARTIKEL';
    let targetKomunitasId = dto.komunitasId || undefined;
    if (!scope.isAdmin) {
      if (kind === 'FAQ') throw new ForbiddenException('FAQ hanya dapat dikelola oleh admin pusat');
      if (targetKomunitasId && !scope.komunitasIds.includes(targetKomunitasId)) {
        throw new ForbiddenException('Anda hanya dapat membuat konten untuk komunitas Anda sendiri');
      }
      targetKomunitasId = targetKomunitasId ?? scope.komunitasIds[0];
    } else {
      await this.assertAdminOwner(actor, kind === 'FAQ' ? null : targetKomunitasId);
    }

    const title = this.assertTitle(dto.title);
    if (!dto.content && !(dto.body && dto.body.trim())) throw new BadRequestException('Isi konten wajib diisi');
    const content = dto.content ? this.sanitize(dto.content) : null;
    const images = this.checkImages(dto.coverImageUrl, dto.imageUrls);
    const { codes, names } = await this.resolveCodes(dto.wasteCodes, targetKomunitasId);
    await this.assertKomunitas(targetKomunitasId);

    const effective = content ?? legacyBodyToContent(dto.body ?? '');
    const tags = dto.tags ?? [];
    const status = dto.status ?? 'DRAFT';
    if (status === 'TAYANG' && effective.blocks.length === 0) {
      throw new BadRequestException('Konten wajib memiliki minimal satu blok isi sebelum ditayangkan');
    }
    const created = await this.createWithUniqueSlug(slugify(title) || 'konten', (slug) => ({
      title,
      slug,
      // body tetap terisi: dari isi lama, atau dari teks polos blok (klien lama tetap bisa membaca).
      body: dto.body ?? contentToPlainText(effective),
      summary: dto.summary?.trim() || null,
      kind,
      visibility: dto.visibility ?? 'KHUSUS_ANGGOTA',
      status,
      isPublished: status === 'TAYANG',
      publishedAt: status === 'TAYANG' ? new Date() : null,
      authorId: actor?.id ?? null,
      publishedById: status === 'TAYANG' ? (actor?.id ?? null) : null,
      ...(targetKomunitasId ? { komunitas: { connect: { id: targetKomunitasId } } } : {}),
      content: content ? (content as unknown as Prisma.InputJsonValue) : Prisma.DbNull,
      searchText: buildSearchText({ title, summary: dto.summary, content: effective, tags, codeNames: names }),
      coverImageUrl: images.cover ?? null,
      imageUrls: images.urls ?? [],
      tags,
      wasteCodes: { create: codes.map((code) => ({ code })) }
    }));
    await this.recordAdminChange(created, actor, 'KNOWLEDGE_ARTICLE_CREATED', { status: created.status });
    if (created.komunitasId && created.status === 'DRAFT') {
      await notifyPengurusAdminChange(
        this.prisma,
        actor,
        created.komunitasId,
        `konten Pengetahuan ${created.title} (draf baru)`,
        'periksa lalu tayangkan bila sudah sesuai',
        { action: 'KNOWLEDGE_ARTICLE_CREATED', articleId: created.id }
      );
    }
    return (await this.toArticles([created]))[0];
  }

  async update(id: string, dto: UpdateArticleDto, actor: AuthUser) {
    const existing = await this.ensureExists(id);
    const scope = await this.assertCanEditArticle(existing, actor);
    const archiveReason = this.archiveGate(existing, actor, dto.status, dto.reason);
    if (!scope.isAdmin) {
      if (dto.kind === 'FAQ') throw new ForbiddenException('FAQ hanya dapat dikelola oleh admin pusat');
      if (dto.komunitasId !== undefined && (dto.komunitasId || null) !== existing.komunitasId) {
        throw new ForbiddenException('Komunitas pemilik konten tidak dapat dipindahkan keluar dari komunitas Anda');
      }
    } else if (dto.kind === 'FAQ' || dto.komunitasId !== undefined) {
      // Admin Wilayah tidak boleh menjadikan konten komunitas sebagai konten pusat/FAQ atau memindahkannya ke luar wilayah.
      await this.assertAdminOwner(actor, dto.kind === 'FAQ' ? null : dto.komunitasId);
    }

    const title = dto.title !== undefined ? this.assertTitle(dto.title) : undefined;
    const content = dto.content ? this.sanitize(dto.content) : undefined;
    const images = this.checkImages(dto.coverImageUrl, dto.imageUrls);
    const targetKomunitasId = dto.komunitasId !== undefined ? dto.komunitasId || null : existing.komunitasId;
    const codesResult = dto.wasteCodes !== undefined ? await this.resolveCodes(dto.wasteCodes, targetKomunitasId) : undefined;
    if (dto.komunitasId) await this.assertKomunitas(dto.komunitasId);

    // Data pencarian dihitung ulang dari keadaan AKHIR (nilai baru, atau nilai yang ada).
    const finalTitle = title ?? existing.title;
    const finalSummary = dto.summary !== undefined ? dto.summary : existing.summary;
    const finalTags = dto.tags ?? existing.tags;
    const finalContent: KnowledgeContent =
      content ?? (existing.content ? (existing.content as unknown as KnowledgeContent) : legacyBodyToContent(dto.body ?? existing.body));
    const codeNames = codesResult?.names ?? [
      ...(
        await this.namesByCodes(
          (await this.prisma.knowledgeArticleWasteCode.findMany({ where: { articleId: id } })).map((c) => c.code),
          targetKomunitasId
        )
      ).values()
    ];

    const status = dto.status;
    if ((status === 'TAYANG' || (status === undefined && existing.status === 'TAYANG')) && finalContent.blocks.length === 0) {
      throw new BadRequestException('Konten wajib memiliki minimal satu blok isi sebelum ditayangkan');
    }
    const codesBefore = codesResult
      ? await this.prisma.knowledgeArticleWasteCode.findMany({ where: { articleId: id }, select: { code: true } })
      : [];
    const updated = await this.prisma.knowledgeArticle.update({
      where: { id },
      data: {
        ...(title !== undefined ? { title } : {}),
        ...(content ? { content: content as unknown as Prisma.InputJsonValue, body: dto.body ?? contentToPlainText(content) } : {}),
        ...(!content && dto.body !== undefined ? { body: dto.body } : {}),
        ...(dto.summary !== undefined ? { summary: dto.summary.trim() || null } : {}),
        ...(dto.kind !== undefined ? { kind: dto.kind } : {}),
        ...(dto.visibility !== undefined ? { visibility: dto.visibility } : {}),
        ...(dto.komunitasId !== undefined ? { komunitasId: dto.komunitasId || null } : {}),
        ...(images.cover !== undefined ? { coverImageUrl: images.cover } : {}),
        ...(images.urls !== undefined ? { imageUrls: images.urls } : {}),
        ...(dto.tags !== undefined ? { tags: dto.tags } : {}),
        ...this.statusData(existing, status, actor),
        searchText: buildSearchText({ title: finalTitle, summary: finalSummary, content: finalContent, tags: finalTags, codeNames }),
        ...(codesResult ? { wasteCodes: { deleteMany: {}, create: codesResult.codes.map((code) => ({ code })) } } : {})
      },
      include: { wasteCodes: { select: { code: true } } }
    });
    const fields: string[] = KOLOM_JEJAK.filter((k) => JSON.stringify(existing[k]) !== JSON.stringify(updated[k]));
    const codeSet = new Set(codesBefore.map((c) => c.code));
    if (codesResult && (codeSet.size !== updated.wasteCodes.length || updated.wasteCodes.some((c) => !codeSet.has(c.code)))) {
      fields.push('wasteCodes');
    }
    if (fields.length > 0) await this.recordAdminChange(updated, actor, 'KNOWLEDGE_ARTICLE_UPDATED', { fields });
    if (archiveReason) await this.recordAdminArchive(existing, actor, archiveReason);
    else await this.recordAdminStatus(existing, updated, actor);
    return (await this.toArticles([updated]))[0];
  }

  /** Jejak perubahan status oleh Admin; tidak mencatat bila status tidak berubah. */
  private async recordAdminStatus(
    existing: { status: string },
    updated: { id: string; title: string; kind: string; komunitasId: string | null; status: string },
    actor: AuthUser
  ): Promise<void> {
    if (existing.status === updated.status) return;
    const action =
      updated.status === 'TAYANG'
        ? 'KNOWLEDGE_ARTICLE_PUBLISHED'
        : updated.status === 'ARSIP'
          ? 'KNOWLEDGE_ARTICLE_ARCHIVED'
          : 'KNOWLEDGE_ARTICLE_DRAFTED';
    await this.recordAdminChange(updated, actor, action, { status: { from: existing.status, to: updated.status } });
  }

  /**
   * Admin A4-D6: Admin yang mengarsipkan konten KOMUNITAS (bukan konten pusat) wajib beralasan 5..300; dikembalikan alasannya, atau
   * null bila aturan ini tidak berlaku (bukan Admin, konten pusat, atau bukan status ARSIP).
   */
  private archiveGate(
    existing: { komunitasId: string | null; status: string },
    actor: AuthUser,
    status: string | undefined,
    rawReason: string | undefined
  ): string | null {
    if (!actor.globalRole || !existing.komunitasId || status !== 'ARSIP' || existing.status === 'ARSIP') return null;
    return adminReason(actor, rawReason);
  }

  /** Setelah commit: audit byAdmin + notifikasi Pengurus komunitas pemilik. */
  private async recordAdminArchive(
    existing: { id: string; title: string; komunitasId: string | null; status: string },
    actor: AuthUser,
    reason: string
  ) {
    await this.prisma.auditLog.create({
      data: {
        actorId: actor.id,
        action: 'KNOWLEDGE_ARTICLE_ARCHIVED',
        entityType: 'KnowledgeArticle',
        entityId: existing.id,
        komunitasId: existing.komunitasId,
        diff: { title: existing.title, status: { from: existing.status, to: 'ARSIP' }, reason, byAdmin: true } as never
      }
    });
    if (existing.komunitasId) {
      await notifyPengurusAdminChange(
        this.prisma,
        actor,
        existing.komunitasId,
        `konten Pengetahuan ${existing.title} (diarsipkan)`,
        reason,
        {
          action: 'KNOWLEDGE_ARTICLE_ARCHIVED',
          articleId: existing.id
        }
      );
    }
  }

  /** `status` dan `isPublished` selalu searah (klien lama membaca `isPublished`); `publishedAt` dan `publishedById` dicatat saat TAYANG. */
  private statusData(
    existing: { publishedAt: Date | null; publishedById?: string | null },
    status: 'DRAFT' | 'TAYANG' | 'ARSIP' | undefined,
    actor?: AuthUser
  ) {
    if (!status) return {};
    return {
      status,
      isPublished: status === 'TAYANG',
      ...(status === 'TAYANG' && !existing.publishedAt ? { publishedAt: new Date() } : {}),
      ...(status === 'TAYANG' && actor ? { publishedById: actor.id } : {})
    };
  }

  async setStatus(id: string, dto: SetStatusDto, actor: AuthUser) {
    const existing = await this.ensureExists(id);
    await this.assertCanEditArticle(existing, actor);
    const archiveReason = this.archiveGate(existing, actor, dto.status, dto.reason);
    if (dto.status === 'TAYANG') {
      this.assertTitle(existing.title);
      if (this.contentOf(existing).blocks.length === 0) {
        throw new BadRequestException('Konten wajib memiliki minimal satu blok isi sebelum ditayangkan');
      }
    }
    const updated = await this.prisma.knowledgeArticle.update({
      where: { id },
      data: this.statusData(existing, dto.status, actor),
      include: { wasteCodes: { select: { code: true } } }
    });
    if (archiveReason) await this.recordAdminArchive(existing, actor, archiveReason);
    else await this.recordAdminStatus(existing, updated, actor);
    return (await this.toArticles([updated]))[0];
  }

  /** Kontrak lama: `{ isPublished }`. TAYANG bila true; bila false, kembali ke DRAFT (arsip dilakukan lewat `setStatus`). */
  async setPublished(id: string, dto: PublishArticleDto, actor: AuthUser) {
    return this.setStatus(id, { status: dto.isPublished ? 'TAYANG' : 'DRAFT' }, actor);
  }

  /** PDF Ilham 7.1 (F3): hapus permanen konten dari arsip dan catat ke AuditLog. */
  async remove(id: string, actor: AuthUser): Promise<{ deleted: true; id: string }> {
    const existing = await this.ensureExists(id);
    await this.assertCanEditArticle(existing, actor);
    // A4-D6: Admin global hanya Lihat + Arsipkan konten komunitas; hapus permanen konten komunitas hanya oleh Pengurus pemiliknya.
    if (existing.komunitasId && actor.globalRole) {
      throw new ForbiddenException('Konten komunitas hanya dapat diarsipkan Admin, bukan dihapus.');
    }
    if (existing.status !== 'ARSIP') {
      throw new BadRequestException('Arsipkan konten terlebih dahulu sebelum menghapus permanen');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.knowledgeArticle.delete({ where: { id: existing.id } });
      await tx.auditLog.create({
        data: {
          actorId: actor?.id ?? null,
          action: 'KNOWLEDGE_ARTICLE_DELETED',
          entityType: 'KnowledgeArticle',
          entityId: existing.id,
          komunitasId: existing.komunitasId,
          diff: {
            title: existing.title,
            slug: existing.slug,
            kind: existing.kind,
            komunitasId: existing.komunitasId
          }
        }
      });
    });
    return { deleted: true, id: existing.id };
  }

  /**
   * Admin A4-D5: Arsip/Publikasikan banyak konten PUSAT sekaligus (maks. 100). Konten komunitas dilewati (diarsipkan satuan dengan alasan,
   * A4-D6). Tiap item lewat `setStatus` (validasi blok isi, pagar wilayah); gagal per item = dilewati.
   */
  async bulkStatus(dto: BulkArticleStatusDto, actor: AuthUser) {
    const scope = this.assertCanManage(actor);
    if (!scope.isAdmin) throw new ForbiddenException('Hanya Admin yang dapat mengubah status banyak konten sekaligus');
    await this.assertAdminOwner(actor, null);
    const ids = [...new Set(dto.ids)];
    const rows = new Map(
      (
        await this.prisma.knowledgeArticle.findMany({
          where: { id: { in: ids } },
          select: { id: true, title: true, komunitasId: true, status: true }
        })
      ).map((r) => [r.id, r])
    );
    const hasil: { id: string; title: string | null; status: 'BERHASIL' | 'DILEWATI'; alasan: string | null }[] = [];
    for (const id of ids) {
      const r = rows.get(id);
      const skip = (alasan: string) => hasil.push({ id, title: r?.title ?? null, status: 'DILEWATI', alasan });
      if (!r) skip('Konten tidak ditemukan');
      else if (r.komunitasId) skip('Konten komunitas hanya dapat diarsipkan satuan dengan alasan');
      else if (r.status === dto.status) skip(dto.status === 'ARSIP' ? 'Konten sudah diarsipkan' : 'Konten sudah tayang');
      else {
        try {
          await this.setStatus(id, { status: dto.status }, actor);
          hasil.push({ id, title: r.title, status: 'BERHASIL', alasan: null });
        } catch (err) {
          if (!(err instanceof BadRequestException || err instanceof ForbiddenException || err instanceof NotFoundException)) throw err;
          skip(err.message);
        }
      }
    }
    const berhasil = hasil.filter((h) => h.status === 'BERHASIL').length;
    return { total: hasil.length, berhasil, dilewati: hasil.length - berhasil, hasil };
  }

  /** Admin A4: urutan FAQ (`sortOrder`). Hanya konten berjenis FAQ; semua id harus ada (400 bila tidak). Tercatat di AuditLog. */
  async reorderFaq(items: ReorderFaqItemDto[], actor: AuthUser) {
    const scope = this.assertCanManage(actor);
    if (!scope.isAdmin) throw new ForbiddenException('Urutan FAQ hanya dapat diatur oleh admin pusat');
    await this.assertAdminOwner(actor, null);
    if (!Array.isArray(items) || items.length === 0) throw new BadRequestException('Daftar urutan FAQ wajib diisi');
    if (items.length > 200) throw new BadRequestException('Maksimal 200 FAQ per permintaan');
    const ids = items.map((i) => i?.id);
    if (ids.some((id) => typeof id !== 'string' || !id) || new Set(ids).size !== ids.length)
      throw new BadRequestException('Setiap FAQ harus unik dan memiliki id');
    if (items.some((i) => !Number.isInteger(i.sortOrder) || i.sortOrder < 0 || i.sortOrder > 100000)) {
      throw new BadRequestException('sortOrder harus bilangan bulat 0 sampai 100000');
    }
    const rows = await this.prisma.knowledgeArticle.findMany({
      where: { id: { in: ids } },
      select: { id: true, kind: true, sortOrder: true }
    });
    const found = new Map(rows.map((r) => [r.id, r]));
    const bad = ids.filter((id) => found.get(id)?.kind !== 'FAQ');
    if (bad.length > 0) throw new BadRequestException(`Bukan FAQ atau tidak ditemukan: ${bad.join(', ')}`);
    await this.prisma.$transaction(async (tx) => {
      for (const it of items) await tx.knowledgeArticle.update({ where: { id: it.id }, data: { sortOrder: it.sortOrder } });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'KNOWLEDGE_FAQ_REORDERED',
          entityType: 'KnowledgeArticle',
          entityId: 'FAQ',
          diff: {
            count: items.length,
            byAdmin: true,
            items: items.map((i) => ({ id: i.id, from: found.get(i.id)?.sortOrder ?? null, to: i.sortOrder }))
          } as never
        }
      });
    });
    return { updated: items.length };
  }

  /** Admin A4: hitungan konten per status dan pemilik (pusat vs komunitas) untuk kartu ringkasan; Admin Wilayah hanya wilayahnya. */
  async summary(actor: AuthUser) {
    const scope = this.assertCanManage(actor);
    let where: Prisma.KnowledgeArticleWhereInput = {};
    if (scope.isAdmin) where = (await this.adminRegionWhere(actor)) ?? {};
    else where = { komunitasId: { in: scope.komunitasIds } };
    const groups = await this.prisma.knowledgeArticle.groupBy({ by: ['status', 'komunitasId'], where, _count: { _all: true } });
    const empty = () => ({ DRAFT: 0, TAYANG: 0, ARSIP: 0, total: 0 });
    const pusat = empty();
    const komunitas = empty();
    for (const g of groups) {
      const bucket = g.komunitasId ? komunitas : pusat;
      bucket[g.status] += g._count._all;
      bucket.total += g._count._all;
    }
    const perStatus = empty();
    for (const k of ['DRAFT', 'TAYANG', 'ARSIP'] as const) perStatus[k] = pusat[k] + komunitas[k];
    perStatus.total = pusat.total + komunitas.total;
    return { total: perStatus.total, perStatus, pusat, komunitas };
  }

  private async ensureExists(id: string) {
    const article = await this.prisma.knowledgeArticle.findUnique({ where: { id } });
    if (!article) {
      throw new NotFoundException('Konten tidak ditemukan');
    }
    return article;
  }
}
