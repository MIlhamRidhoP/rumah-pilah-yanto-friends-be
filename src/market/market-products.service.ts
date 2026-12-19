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
import { Prisma } from '@green-community/database';
import type { AuthUser, MarketMyProduct, MarketProductManage, MarketProductSummary } from '@green-community/types';
import { ilikeContains } from '../common/teks-like';
import { MediaService } from '../media/media.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { MAX_STOCK } from './dto/product.dto';
import type { CreateProductDto, CreateProductFromProcessingDto, UpdateProductDto } from './dto/product.dto';
import type { ManageProductsQueryDto, ProductListQueryDto } from './dto/queries.dto';
import { assertMember, assertPengurus, isMemberOf, isPengurusOf, pageOf } from './market-access';

export const MARKET_MEDIA_FOLDER = 'market-products';
export const MAX_LOOKUP_IDS = 20;

const MANAGE_INCLUDE = { ownerMembership: { select: { user: { select: { name: true } } } } } satisfies Prisma.MarketProductInclude;
type ProductRow = Prisma.MarketProductGetPayload<Record<string, never>>;
type ManageRow = Prisma.MarketProductGetPayload<{ include: typeof MANAGE_INCLUDE }>;

/**
 * Produk Pasar. Hanya Pengurus komunitas itu yang menulis (admin global dan peran lain tidak). Anggota membaca produk ACTIVE komunitasnya;
 * DRAFT dan INACTIVE hanya terlihat Pengurus. Tidak ada hapus (produk dinonaktifkan karena baris pesanan merujuknya).
 * Catatan arsitektur: membaca `komunitasMembership` langsung (hanya baca) untuk memeriksa pemilik anggota, mengikuti preseden knowledge-hub.
 */
@Injectable()
export class MarketProductsService {
  private readonly logger = new Logger(MarketProductsService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(MediaService) private readonly media: MediaService,
    // Pengurus tahap 7: notifikasi ke anggota yang ditunjuk sebagai pemilik produk dan ke Petugas pencatat olahan. Opsional untuk pemakai lama.
    @Optional() @Inject(NotificationsService) private readonly notifications?: Pick<NotificationsService, 'notify'>
  ) {}

  /** Setelah commit; kegagalan notifikasi hanya dicatat dan tidak menggagalkan penyimpanan. */
  private async notifyUser(userId: string, title: string, body: string, metadata: Record<string, unknown>) {
    if (!this.notifications) return;
    try {
      await this.notifications.notify(userId, 'SYSTEM', title, body, metadata);
    } catch (err) {
      this.logger.error(`Gagal mengirim notifikasi Pasar: ${(err as Error).message}`);
    }
  }

  /** Keputusan pemilik 12 Des No. 8: anggota yang ditunjuk sebagai pemilik produk diberi tahu (tanpa persetujuan). */
  private async notifyNewOwner(
    ownerMembershipId: string | null,
    actorId: string,
    product: { id: string; name: string; komunitasId: string }
  ) {
    if (!ownerMembershipId) return;
    const m = await this.prisma.komunitasMembership.findUnique({ where: { id: ownerMembershipId }, select: { userId: true } });
    if (!m || m.userId === actorId) return;
    await this.notifyUser(
      m.userId,
      'Anda ditunjuk sebagai pemilik produk',
      `Pengurus menunjuk Anda sebagai pemilik produk "${product.name}" di Pasar.`,
      {
        kind: 'PRODUCT_OWNER_ASSIGNED',
        productId: product.id,
        komunitasId: product.komunitasId
      }
    );
  }

  private toSummary(row: ProductRow): MarketProductSummary {
    return {
      id: row.id,
      komunitasId: row.komunitasId,
      name: row.name,
      description: row.description,
      category: row.category,
      unit: row.unit,
      price: Number(row.price),
      stock: row.stock,
      photoUrl: row.photoUrl,
      ownerType: row.ownerType,
      fromProcessing: row.fromProcessing,
      // Pengurus tahap 7: penanda "Dari olahan" untuk warga (sama dengan fromProcessing; nama sesuai kontrak FE).
      dariOlahan: row.fromProcessing,
      soldOut: row.stock <= 0
    };
  }

  private toManage(row: ManageRow): MarketProductManage {
    return {
      ...this.toSummary(row),
      status: row.status,
      ownerMembershipId: row.ownerMembershipId,
      ownerName: row.ownerMembership?.user.name ?? null,
      updatedAt: row.updatedAt.toISOString()
    };
  }

  private search(q: string | undefined): Prisma.MarketProductWhereInput {
    const text = (q ?? '').trim();
    if (!text) return {};
    return { OR: [{ name: ilikeContains(text) }, { description: ilikeContains(text) }] };
  }

  /** Foto harus media milik sistem di folder `market-products`; string kosong/null melepas foto. */
  private photo(value: string | null | undefined): string | null | undefined {
    if (value === undefined) return undefined;
    const url = (value ?? '').trim();
    if (!url) return null;
    if (!this.media.isOwnMediaUrl(url, MARKET_MEDIA_FOLDER))
      throw new BadRequestException('Foto produk harus diunggah lewat aplikasi (media milik sistem)');
    return url;
  }

  private async resolveOwner(komunitasId: string, ownerType: 'KOMUNITAS' | 'ANGGOTA', ownerMembershipId: string | null | undefined) {
    if (ownerType === 'KOMUNITAS') {
      if (ownerMembershipId) throw new BadRequestException('Produk milik komunitas tidak punya anggota pemilik');
      return { ownerType, ownerMembershipId: null };
    }
    if (!ownerMembershipId) throw new BadRequestException('Anggota pemilik wajib dipilih');
    const membership = await this.prisma.komunitasMembership.findUnique({
      where: { id: ownerMembershipId },
      select: { komunitasId: true, role: true, status: true }
    });
    if (!membership || membership.komunitasId !== komunitasId || membership.role !== 'ANGGOTA' || membership.status !== 'ACTIVE') {
      throw new BadRequestException('Pemilik harus anggota aktif komunitas ini');
    }
    return { ownerType, ownerMembershipId };
  }

  async listForMember(user: AuthUser, komunitasId: string, query: ProductListQueryDto) {
    assertMember(user, komunitasId);
    const { page, pageSize } = pageOf(query);
    const where: Prisma.MarketProductWhereInput = {
      komunitasId,
      status: 'ACTIVE',
      ...(query.category ? { category: query.category } : {}),
      ...(query.fromProcessing !== undefined ? { fromProcessing: query.fromProcessing } : {}),
      ...this.search(query.q)
    };
    const [rows, total] = await Promise.all([
      this.prisma.marketProduct.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
      this.prisma.marketProduct.count({ where })
    ]);
    return { items: rows.map((r) => this.toSummary(r)), total, page, pageSize };
  }

  /**
   * Produk aktif komunitas berdasarkan ID (maks 20), untuk memeriksa isi keranjang terhadap harga dan stok terkini tanpa bergantung pada
   * halaman daftar. ID yang tidak ada, draf/arsip, atau milik komunitas lain tidak ikut dikembalikan (FE menandainya tidak tersedia).
   */
  async lookupForMember(user: AuthUser, komunitasId: string, ids: string[]): Promise<{ items: MarketProductSummary[] }> {
    assertMember(user, komunitasId);
    const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 40))];
    if (unique.length > MAX_LOOKUP_IDS) throw new BadRequestException(`Maksimal ${MAX_LOOKUP_IDS} produk sekali periksa`);
    if (unique.length === 0) return { items: [] };
    const rows = await this.prisma.marketProduct.findMany({ where: { id: { in: unique }, komunitasId, status: 'ACTIVE' } });
    return { items: rows.map((r) => this.toSummary(r)) };
  }

  /** Bukan anggota, atau produk draf/arsip bagi non-Pengurus: 404 (tidak membocorkan keberadaan). */
  async findForMember(user: AuthUser, id: string): Promise<MarketProductSummary> {
    const row = await this.prisma.marketProduct.findUnique({ where: { id } });
    if (!row || !isMemberOf(user, row.komunitasId)) throw new NotFoundException('Produk tidak ditemukan');
    if (row.status !== 'ACTIVE' && !isPengurusOf(user, row.komunitasId)) throw new NotFoundException('Produk tidak ditemukan');
    return this.toSummary(row);
  }

  async manageList(user: AuthUser, komunitasId: string, query: ManageProductsQueryDto) {
    assertPengurus(user, komunitasId);
    const { page, pageSize } = pageOf(query, 100);
    const where: Prisma.MarketProductWhereInput = {
      komunitasId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.fromProcessing !== undefined ? { fromProcessing: query.fromProcessing } : {}),
      ...this.search(query.q)
    };
    const [rows, total] = await Promise.all([
      this.prisma.marketProduct.findMany({
        where,
        include: MANAGE_INCLUDE,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize
      }),
      this.prisma.marketProduct.count({ where })
    ]);
    // UY08: hitung total jumlah yang sedang dipesan (PENDING) per produk dalam satu query groupBy (tanpa N+1).
    const ids = rows.map((r) => r.id);
    const pendingByProduct = new Map<string, number>();
    if (ids.length > 0) {
      const grouped = await this.prisma.marketOrderLine.groupBy({
        by: ['productId'],
        where: { productId: { in: ids }, order: { status: 'PENDING' } },
        _sum: { qty: true }
      });
      for (const g of grouped) pendingByProduct.set(g.productId, g._sum.qty ?? 0);
    }
    return { items: rows.map((r) => ({ ...this.toManage(r), pendingOrderQty: pendingByProduct.get(r.id) ?? 0 })), total, page, pageSize };
  }

  /** Satu produk untuk Pengurus (form edit), tanpa bergantung pada halaman daftar. Produk komunitas lain: 404. */
  async manageOne(user: AuthUser, komunitasId: string, id: string): Promise<MarketProductManage> {
    assertPengurus(user, komunitasId);
    const row = await this.prisma.marketProduct.findFirst({ where: { id, komunitasId }, include: MANAGE_INCLUDE });
    if (!row) throw new NotFoundException('Produk tidak ditemukan');
    return this.toManage(row);
  }

  /** Keputusan tim No. 22: komunitas yang ditangguhkan tidak boleh berjualan di Pasar. */
  private async assertKomunitasNotSuspended(komunitasId: string): Promise<void> {
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { suspendedAt: true } });
    if (k?.suspendedAt) {
      throw new ForbiddenException('Komunitas ini sedang ditangguhkan sehingga aktivitas Pasar sementara dihentikan.');
    }
  }

  async create(user: AuthUser, komunitasId: string, dto: CreateProductDto): Promise<MarketProductManage> {
    assertPengurus(user, komunitasId);
    await this.assertKomunitasNotSuspended(komunitasId);
    const owner = await this.resolveOwner(komunitasId, dto.ownerType ?? 'KOMUNITAS', dto.ownerMembershipId);
    const photoUrl = this.photo(dto.photoUrl);
    const row = await this.prisma.marketProduct.create({
      data: {
        komunitasId,
        ...owner,
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        category: dto.category,
        unit: dto.unit.trim(),
        price: dto.price,
        stock: dto.stock ?? 0,
        photoUrl: photoUrl ?? null,
        fromProcessing: dto.fromProcessing ?? false,
        status: dto.status ?? 'DRAFT'
      },
      include: MANAGE_INCLUDE
    });
    await this.notifyNewOwner(owner.ownerMembershipId, user.id, row);
    return this.toManage(row);
  }

  /** Stok tidak diubah di sini (lihat `adjustStock`). Produk harus milik `komunitasId` di rute, bila tidak 404. */
  async update(user: AuthUser, komunitasId: string, id: string, dto: UpdateProductDto): Promise<MarketProductManage> {
    assertPengurus(user, komunitasId);
    await this.assertKomunitasNotSuspended(komunitasId);
    const existing = await this.prisma.marketProduct.findFirst({ where: { id, komunitasId } });
    if (!existing) throw new NotFoundException('Produk tidak ditemukan');
    const photoUrl = this.photo(dto.photoUrl);
    let owner: { ownerType: 'KOMUNITAS' | 'ANGGOTA'; ownerMembershipId: string | null } | undefined;
    if (dto.ownerType !== undefined || dto.ownerMembershipId !== undefined) {
      const type = dto.ownerType ?? existing.ownerType;
      const ownerId = type === 'KOMUNITAS' ? null : (dto.ownerMembershipId ?? existing.ownerMembershipId);
      // Pemilik hanya divalidasi bila BERUBAH: pemilik lama yang sudah tidak aktif tidak boleh memblokir suntingan lain (harga, stok, status).
      if (type !== existing.ownerType || ownerId !== existing.ownerMembershipId) {
        owner = await this.resolveOwner(komunitasId, type, ownerId ?? undefined);
      }
    }
    const row = await this.prisma.marketProduct.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.description !== undefined ? { description: dto.description.trim() || null } : {}),
        ...(dto.category !== undefined ? { category: dto.category } : {}),
        ...(dto.unit !== undefined ? { unit: dto.unit.trim() } : {}),
        ...(dto.price !== undefined ? { price: dto.price } : {}),
        ...(photoUrl !== undefined ? { photoUrl } : {}),
        ...(dto.fromProcessing !== undefined ? { fromProcessing: dto.fromProcessing } : {}),
        ...(dto.status !== undefined ? { status: dto.status } : {}),
        ...(owner ? owner : {})
      },
      include: MANAGE_INCLUDE
    });
    // N9: foto lama dihapus dari penyimpanan bila diganti/dilepas dan tidak dipakai produk lain.
    if (photoUrl !== undefined && existing.photoUrl && existing.photoUrl !== photoUrl) {
      const dipakaiLain = await this.prisma.marketProduct.count({ where: { photoUrl: existing.photoUrl, id: { not: id } } });
      if (dipakaiLain === 0) await this.media.deleteOwnFile(existing.photoUrl, [MARKET_MEDIA_FOLDER]);
    }
    // Pemilik baru (diganti atau ditunjuk) diberi tahu; pemilik yang tidak berubah tidak.
    if (owner?.ownerMembershipId) await this.notifyNewOwner(owner.ownerMembershipId, user.id, row);
    return this.toManage(row);
  }

  /**
   * Pengurus tahap 7 (keputusan pemilik 12 Des No. 10) + sisa kg (12 Des): satu produk dari beberapa catatan olahan. Syarat: catatan milik
   * komunitas ini, belum terhapus, berjenis sama, dan sisa kg cukup. Satu catatan boleh dipakai beberapa produk selama total `usedKg`
   * <= `quantityKg`. `items[{recordId, usedKg}]` memakai sebagian; `recordIds` lama memakai SELURUH sisa tiap catatan. Pemeriksaan sisa
   * dan penulisan tautan berada dalam satu transaksi di bawah advisory lock per komunitas (anti balapan).
   */
  async createFromProcessing(user: AuthUser, komunitasId: string, dto: CreateProductFromProcessingDto) {
    assertPengurus(user, komunitasId);
    await this.assertKomunitasNotSuspended(komunitasId);
    // Daftar yang diminta: usedCents null = seluruh sisa (bentuk lama).
    const requested: { recordId: string; usedCents: number | null }[] =
      dto.items && dto.items.length > 0
        ? dto.items.map((i) => ({ recordId: i.recordId, usedCents: Math.round(Number(i.usedKg) * 100) }))
        : (dto.recordIds ?? []).map((recordId) => ({ recordId, usedCents: null }));
    if (requested.length === 0) throw new BadRequestException('Pilih minimal satu catatan olahan');
    const recordIds = requested.map((r) => r.recordId);
    if (new Set(recordIds).size !== recordIds.length) throw new BadRequestException('Catatan olahan tidak boleh dipilih dua kali');
    if (requested.some((r) => r.usedCents !== null && r.usedCents < 1)) {
      throw new BadRequestException('Jumlah kg yang dipakai harus lebih dari 0');
    }
    const owner = await this.resolveOwner(komunitasId, dto.ownerType ?? 'KOMUNITAS', dto.ownerMembershipId);
    const photoUrl = this.photo(dto.photoUrl);

    let row: ManageRow;
    let records: { id: string; typeId: string; createdById: string; type: { id: string; name: string } }[] = [];
    let usage: { recordId: string; usedKg: number }[] = [];
    let typeName = '';
    let totalKg = 0;
    try {
      row = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'olahan-sisa:' + komunitasId})::bigint)`;
        const found = await tx.processingRecord.findMany({
          where: { id: { in: recordIds }, komunitasId, deletedAt: null },
          include: { type: { select: { id: true, name: true } }, productLinks: { select: { usedKg: true } } }
        });
        if (found.length !== recordIds.length) {
          throw new BadRequestException('Ada catatan olahan yang tidak ditemukan di komunitas ini atau sudah dihapus');
        }
        if (new Set(found.map((r) => r.typeId)).size !== 1) {
          throw new BadRequestException('Catatan olahan yang digabung harus berjenis sama');
        }
        const byId = new Map(found.map((r) => [r.id, r]));
        const links = requested.map((req) => {
          const rec = byId.get(req.recordId) as (typeof found)[number];
          const sisaCents =
            Math.round(Number(rec.quantityKg) * 100) - rec.productLinks.reduce((n, l) => n + Math.round(Number(l.usedKg) * 100), 0);
          if (req.usedCents === null && sisaCents <= 0) {
            throw new ConflictException('Ada catatan olahan yang sudah dipakai untuk produk lain (sisa 0 kg)');
          }
          const usedCents = req.usedCents ?? sisaCents;
          if (usedCents > sisaCents) {
            throw new ConflictException(
              `Sisa catatan olahan tinggal ${sisaCents / 100} kg, tidak cukup untuk ${usedCents / 100} kg. Kurangi jumlah yang dipakai.`
            );
          }
          return { recordId: rec.id, usedCents };
        });
        records = found;
        typeName = found[0].type.name;
        usage = links.map((l) => ({ recordId: l.recordId, usedKg: l.usedCents / 100 }));
        totalKg = links.reduce((n, l) => n + l.usedCents, 0) / 100;
        const created = await tx.marketProduct.create({
          data: {
            komunitasId,
            ...owner,
            name: dto.name?.trim() || typeName,
            description: dto.description?.trim() || null,
            category: dto.category ?? 'OLAHAN',
            unit: dto.unit?.trim() || 'kg',
            price: dto.price,
            stock: dto.stock ?? 0,
            photoUrl: photoUrl ?? null,
            fromProcessing: true,
            status: dto.status ?? 'DRAFT'
          },
          include: MANAGE_INCLUDE
        });
        await tx.marketProductProcessingRecord.createMany({
          data: usage.map((u) => ({ productId: created.id, recordId: u.recordId, usedKg: u.usedKg, createdById: user.id }))
        });
        await tx.auditLog.create({
          data: {
            actorId: user.id,
            action: 'MARKET_PRODUCT_FROM_PROCESSING',
            entityType: 'MarketProduct',
            entityId: created.id,
            komunitasId,
            diff: { recordIds, items: usage, typeId: found[0].typeId, typeName, totalKg, name: created.name }
          }
        });
        return created;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('Ada catatan olahan yang baru saja dipakai untuk produk lain');
      }
      throw error;
    }
    await this.notifyNewOwner(owner.ownerMembershipId, user.id, row);
    // Petugas pencatat diberi tahu bahwa hasil olahannya dijadikan produk (satu notifikasi per orang).
    const recorderIds = [...new Set(records.map((r) => r.createdById))].filter((id) => id !== user.id);
    for (const userId of recorderIds) {
      await this.notifyUser(
        userId,
        'Hasil olahan dijadikan produk',
        `Catatan olahan ${typeName} Anda dijadikan produk "${row.name}" di Pasar.`,
        {
          kind: 'PROCESSING_TO_PRODUCT',
          productId: row.id,
          komunitasId
        }
      );
    }
    return {
      ...this.toManage(row),
      olahan: { recordIds, items: usage, recordCount: records.length, typeId: records[0].typeId, typeName, totalKg }
    };
  }

  /** Penyesuaian stok ATOMIK di database: `stock = stock + delta` hanya bila hasilnya 0..batas, sehingga penyesuaian bersamaan tidak saling menimpa. */
  async adjustStock(user: AuthUser, komunitasId: string, id: string, delta: number): Promise<{ id: string; stock: number }> {
    assertPengurus(user, komunitasId);
    await this.assertKomunitasNotSuspended(komunitasId);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > MAX_STOCK)
      throw new BadRequestException('Selisih stok harus bilangan bulat tidak nol');
    const rows = await this.prisma.$queryRaw<{ stock: number }[]>`
      UPDATE market_products SET stock = stock + ${delta}::int, "updatedAt" = now()
      WHERE id = ${id} AND "komunitasId" = ${komunitasId} AND stock + ${delta}::int >= 0 AND stock + ${delta}::int <= ${MAX_STOCK}::int
      RETURNING stock`;
    if (rows.length === 1) return { id, stock: rows[0].stock };
    const exists = await this.prisma.marketProduct.findFirst({ where: { id, komunitasId }, select: { id: true } });
    if (!exists) throw new NotFoundException('Produk tidak ditemukan');
    throw new ConflictException(delta < 0 ? 'Stok tidak cukup untuk dikurangi sebanyak itu' : 'Stok melebihi batas maksimum');
  }

  /** "Produk saya": produk yang dimiliki keanggotaan ANGGOTA pengguna ini (hanya baca). */
  async mine(user: AuthUser): Promise<MarketMyProduct[]> {
    const membershipIds = user.memberships.filter((m) => m.role === 'ANGGOTA').map((m) => m.membershipId);
    if (membershipIds.length === 0) return [];
    const rows = await this.prisma.marketProduct.findMany({
      where: { ownerMembershipId: { in: membershipIds } },
      include: { komunitas: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 100
    });
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      unit: r.unit,
      price: Number(r.price),
      stock: r.stock,
      photoUrl: r.photoUrl,
      status: r.status,
      komunitasName: r.komunitas.name
    }));
  }
}
