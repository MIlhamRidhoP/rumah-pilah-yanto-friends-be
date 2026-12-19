import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { CatalogItemStatus, Prisma, WasteCatalogCategory, WasteFacility } from '@green-community/database';
import { catalogCategoriesForFacilities, FACILITY_MANAGED_CATEGORIES, type AuthUser } from '@green-community/types';
import { assertAdminRegionForKomunitas, assertAdminRegionScope, isSuperAdmin } from '../common/super-admin';
import { changedFields } from '../audit-log/audit-diff';
import { adminReason, isAdminActor, notifyPengurusAdminChange } from '../common/admin-ubah-data';
import { PrismaService } from '../prisma/prisma.service';
import { CreateCatalogItemDto } from './dto/create-catalog-item.dto';
import { UpdateCatalogItemDto } from './dto/update-catalog-item.dto';
import { UpdatePriceDto } from './dto/update-price.dto';
import { ilikeContains } from '../common/teks-like';

interface ListCatalogQuery {
  komunitasId?: string;
  category?: WasteCatalogCategory;
  status?: CatalogItemStatus;
  search?: string;
  sortBy?: string;
  sortOrder?: string;
  page?: number;
  pageSize?: number;
}

const CATALOG_SORT_FIELDS = ['sku', 'name', 'category', 'currentPrice', 'updatedAt'] as const;

/** Dikirim saat NAMA item katalog acuan (komunitasId null) berubah; payload `{ sku }`. Pengetahuan menghitung ulang teks pencarian artikel terkait. */
export const CATALOG_REFERENCE_RENAMED = 'catalog.reference-renamed';

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const PRICE_SCHEDULE_MAX_DAYS = 366;
export const UOM_LOCKED_MESSAGE = 'Satuan tidak bisa diubah karena jenis ini sudah dipakai setoran. Buat jenis baru.';

/** Awal hari (00.00) zona Asia/Jakarta (UTC+7, tanpa DST) yang memuat `d`. */
export function jakartaDayStart(d: Date): Date {
  return new Date(Math.floor((d.getTime() + WIB_OFFSET_MS) / DAY_MS) * DAY_MS - WIB_OFFSET_MS);
}

/**
 * Menafsirkan `effectiveFrom` harga. Mengembalikan `null` bila berlaku langsung (kosong, atau <= sekarang tetapi tidak sebelum hari ini 00.00 WIB);
 * `Date` bila terjadwal di masa depan. Menolak (400) tanggal sebelum hari ini dan lebih dari 366 hari ke depan.
 */
export function resolveEffectiveFrom(raw: string | undefined, now: Date): Date | null {
  if (raw === undefined || raw === null || raw === '') return null;
  const at = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T00:00:00+07:00`) : new Date(raw);
  if (Number.isNaN(at.getTime())) throw new BadRequestException('Tanggal berlaku tidak valid');
  if (at < jakartaDayStart(now)) throw new BadRequestException('Tanggal berlaku tidak boleh sebelum hari ini');
  if (at.getTime() > now.getTime() + PRICE_SCHEDULE_MAX_DAYS * DAY_MS) {
    throw new BadRequestException(`Tanggal berlaku maksimal ${PRICE_SCHEDULE_MAX_DAYS} hari ke depan`);
  }
  return at.getTime() <= now.getTime() ? null : at;
}

const formatRupiah = (n: number) => `Rp ${Math.round(n).toLocaleString('id-ID')}`;

@Injectable()
export class WasteCatalogService {
  // `events` opsional agar pemanggil/tes yang hanya butuh Prisma tetap bisa membuat service ini.
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly events?: EventEmitter2
  ) {}

  async list(query: ListCatalogQuery, actor: AuthUser) {
    const staf = await this.assertCanRead(query.komunitasId ?? null, actor);
    // R-5: jenis NONAKTIF (ARCHIVED) hanya terlihat oleh staf komunitas (Pengurus/Petugas) dan Admin; anggota biasa hanya melihat yang aktif.
    if (query.status === 'ARCHIVED' && !staf) {
      throw new ForbiddenException('Hanya staf komunitas yang dapat melihat jenis nonaktif');
    }
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = query.pageSize && query.pageSize > 0 ? query.pageSize : 50;

    const where: Prisma.WasteCatalogItemWhereInput = {
      // Omitted komunitasId means "the platform-wide reference catalog" (komunitasId IS NULL);
      // a value scopes to that komunitas's own catalog.
      komunitasId: query.komunitasId ?? null,
      ...(query.category ? { category: query.category } : {}),
      // ARCHIVED items belong to a facility the komunitas switched off — hide them from the
      // default listing (they stay queryable with an explicit ?status=ARCHIVED).
      ...(query.status ? { status: query.status } : { status: { not: 'ARCHIVED' } }),
      ...(query.search ? { OR: [{ sku: ilikeContains(query.search) }, { name: ilikeContains(query.search) }] } : {})
    };

    const sortField = CATALOG_SORT_FIELDS.find((f) => f === query.sortBy) ?? 'category';
    const sortOrder = query.sortOrder === 'desc' ? 'desc' : 'asc';

    // Harga terjadwal yang sudah jatuh tempo diterapkan sebelum daftar dibaca (lazy apply; cron hanya pelengkap).
    await this.applyDueScheduledPrices({ komunitasId: query.komunitasId ?? null });

    const [rows, total] = await Promise.all([
      this.prisma.wasteCatalogItem.findMany({
        where,
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { [sortField]: sortOrder }
      }),
      this.prisma.wasteCatalogItem.count({ where })
    ]);

    // Tambahan per baris (dua kueri agregat, tanpa N+1): jumlah baris setoran yang memakai jenis ini dan jadwal harga aktif.
    const ids = rows.map((r) => r.id);
    const [usage, schedules] = ids.length
      ? await Promise.all([
          this.prisma.wasteTransactionLine.groupBy({
            by: ['catalogItemId'],
            where: { catalogItemId: { in: ids } },
            _count: { _all: true }
          }),
          this.prisma.wasteCatalogScheduledPrice.findMany({
            where: { catalogItemId: { in: ids }, appliedAt: null, cancelledAt: null },
            orderBy: { effectiveFrom: 'asc' }
          })
        ])
      : [[], []];
    const usageById = new Map(usage.map((u) => [u.catalogItemId, u._count._all]));
    const scheduleById = new Map(schedules.map((sc) => [sc.catalogItemId, sc]));
    const items = rows.map((r) => ({
      ...r,
      usageCount: usageById.get(r.id) ?? 0,
      scheduledPrice: scheduleById.has(r.id) ? this.toScheduled(scheduleById.get(r.id)!) : null
    }));

    return { items, total, page, pageSize };
  }

  private toScheduled(
    sc: {
      id: string;
      price: Prisma.Decimal;
      priceTiers: Prisma.JsonValue | null;
      effectiveFrom: Date;
      createdById: string;
      createdAt: Date;
    },
    createdByName?: string | null
  ) {
    return {
      id: sc.id,
      price: Number(sc.price),
      priceTiers: sc.priceTiers,
      effectiveFrom: sc.effectiveFrom,
      createdById: sc.createdById,
      createdByName: createdByName ?? null,
      createdAt: sc.createdAt
    };
  }

  /** Rincian satu item untuk layar kelola: findOne + `usageCount` (baris setoran yang memakai jenis ini, untuk dialog nonaktif/hapus) + jadwal harga aktif. */
  async detail(id: string, actor: AuthUser) {
    const item = await this.findOne(id);
    await this.assertCanReadItem(item, actor);
    const [usageCount, scheduled] = await Promise.all([
      this.prisma.wasteTransactionLine.count({ where: { catalogItemId: id } }),
      this.prisma.wasteCatalogScheduledPrice.findFirst({
        where: { catalogItemId: id, appliedAt: null, cancelledAt: null },
        include: { createdBy: { select: { name: true } } }
      })
    ]);
    return { ...item, usageCount, scheduledPrice: scheduled ? this.toScheduled(scheduled, scheduled.createdBy.name) : null };
  }

  /**
   * Menerapkan harga terjadwal yang `effectiveFrom`-nya sudah tiba. Aman dipanggil berulang dan bersamaan: tiap jadwal "diklaim" lewat
   * updateMany bersyarat (appliedAt NULL) di dalam transaksi. Menulis satu baris riwayat (harga LAMA, effectiveDate = effectiveFrom, jadi penilaian
   * setoran berdasarkan tanggal timbang tetap benar), memperbarui currentPrice/priceTiers, jejak audit, dan notifikasi (bila setelan menyala).
   * Dipanggil lazy dari pembacaan/penilaian harga dan oleh cron ringan.
   */
  async applyDueScheduledPrices(scope: { itemIds?: string[]; komunitasId?: string | null } = {}, now = new Date()): Promise<number> {
    const due = await this.prisma.wasteCatalogScheduledPrice.findMany({
      where: {
        appliedAt: null,
        cancelledAt: null,
        effectiveFrom: { lte: now },
        ...(scope.itemIds ? { catalogItemId: { in: scope.itemIds } } : {}),
        ...(scope.komunitasId !== undefined ? { catalogItem: { komunitasId: scope.komunitasId } } : {})
      },
      orderBy: { effectiveFrom: 'asc' },
      take: 500
    });
    let applied = 0;
    for (const sc of due) {
      const notice = await this.prisma.$transaction(async (tx) => {
        const claim = await tx.wasteCatalogScheduledPrice.updateMany({
          where: { id: sc.id, appliedAt: null, cancelledAt: null },
          data: { appliedAt: now }
        });
        if (claim.count === 0) return null;
        const item = await tx.wasteCatalogItem.findUnique({ where: { id: sc.catalogItemId } });
        if (!item) return null;
        const before = item.currentPrice === null ? null : Number(item.currentPrice);
        const after = Number(sc.price);
        const changed = before === null || before !== after;
        if (changed) {
          await tx.wasteCatalogPriceHistory.create({
            data: { itemId: item.id, price: item.currentPrice, effectiveDate: sc.effectiveFrom, changedById: sc.createdById }
          });
        }
        await tx.wasteCatalogItem.update({
          where: { id: item.id },
          data: {
            currentPrice: sc.price,
            ...(item.status === 'ARCHIVED' ? {} : { status: 'ACTIVE' as const }),
            ...(sc.priceTiers !== null ? { priceTiers: sc.priceTiers as Prisma.InputJsonValue } : {})
          }
        });
        await tx.auditLog.create({
          data: {
            actorId: sc.createdById,
            action: 'CATALOG_PRICE_CHANGED',
            entityType: 'WasteCatalogItem',
            entityId: item.id,
            komunitasId: item.komunitasId,
            diff: {
              sku: item.sku,
              price: { from: before, to: after },
              effectiveDate: sc.effectiveFrom.toISOString(),
              scheduled: true,
              scheduleId: sc.id
            }
          }
        });
        applied++;
        return changed ? { item, price: after } : null;
      });
      if (notice) await this.notifyPriceChange(notice.item, notice.price);
    }
    return applied;
  }

  /** Cron ringan: menerapkan jadwal jatuh tempo walau tidak ada yang membaca katalog (agar notifikasi harga terkirim tepat waktu). Mati bila CATALOG_SCHEDULE_CRON=false. */
  @Cron('*/10 * * * *')
  async handleScheduledPricesCron(): Promise<void> {
    if (process.env.CATALOG_SCHEDULE_CRON === 'false') return;
    try {
      await this.applyDueScheduledPrices();
    } catch {
      // Tidak fatal: pembacaan berikutnya menerapkan lagi (lazy apply).
    }
  }

  /** Satu notifikasi ringkas per perubahan harga ke ANGGOTA aktif komunitas, hanya bila `priceChangeNotify` menyala. Gagal kirim tidak membatalkan harga. */
  private async notifyPriceChange(
    item: { id: string; komunitasId: string | null; name: string; uom: string },
    price: number
  ): Promise<void> {
    if (!item.komunitasId) return;
    try {
      const k = await this.prisma.komunitas.findUnique({ where: { id: item.komunitasId }, select: { priceChangeNotify: true } });
      if (!k?.priceChangeNotify) return;
      const members = await this.prisma.komunitasMembership.findMany({
        where: { komunitasId: item.komunitasId, role: 'ANGGOTA', status: 'ACTIVE' },
        select: { userId: true }
      });
      const userIds = [...new Set(members.map((m) => m.userId))];
      if (userIds.length === 0) return;
      await this.prisma.notification.createMany({
        data: userIds.map((userId) => ({
          userId,
          type: 'SYSTEM' as const,
          title: 'Harga setoran berubah',
          body: `${item.name} kini ${formatRupiah(price)} per ${item.uom === 'KG' ? 'kg' : 'pcs'}.`,
          metadata: { kind: 'HARGA_BERUBAH', komunitasId: item.komunitasId, catalogItemId: item.id, price } as Prisma.InputJsonValue
        }))
      });
    } catch {
      // Notifikasi pelengkap; abaikan galatnya.
    }
  }

  async findOne(id: string) {
    await this.applyDueScheduledPrices({ itemIds: [id] });
    const item = await this.prisma.wasteCatalogItem.findUnique({
      where: { id },
      include: { priceHistory: { orderBy: { effectiveDate: 'desc' }, take: 10 } }
    });
    if (!item) throw new NotFoundException('Item katalog tidak ditemukan');
    return item;
  }

  /**
   * Pagar baca: katalog acuan (komunitasId null) terbuka untuk user login. Katalog komunitas hanya untuk anggota ACTIVE komunitas itu
   * (peran apa pun) atau admin global (Admin Wilayah dibatasi wilayahnya, 403 di luar wilayah). Selain itu 404 agar keberadaan item tidak bocor.
   */
  private async assertCanRead(komunitasId: string | null, actor: AuthUser): Promise<boolean> {
    if (!komunitasId) return !!actor.globalRole;
    if (actor.globalRole) {
      await assertAdminRegionForKomunitas(this.prisma, actor, komunitasId);
      return true;
    }
    const member = await this.prisma.komunitasMembership.findFirst({
      where: { komunitasId, userId: actor.id, status: 'ACTIVE' },
      select: { role: true }
    });
    if (!member) throw new NotFoundException('Item katalog tidak ditemukan');
    // Mengembalikan true bila pembaca adalah staf (Admin, atau Pengurus/Petugas komunitas itu).
    return member.role === 'PENGURUS' || member.role === 'PETUGAS';
  }

  /** R-5: baca satu item; item NONAKTIF (ARCHIVED) hanya untuk staf/Admin, bagi anggota biasa tetap 404 (keberadaan tidak bocor). */
  private async assertCanReadItem(item: { komunitasId: string | null; status: CatalogItemStatus }, actor: AuthUser): Promise<void> {
    const staf = await this.assertCanRead(item.komunitasId, actor);
    if (item.status === 'ARCHIVED' && !staf) throw new NotFoundException('Item katalog tidak ditemukan');
  }

  /**
   * Keputusan tim No. 23: katalog acuan platform (`komunitasId === null`) hanya boleh diubah Super Admin.
   * Untuk katalog komunitas: Super Admin bebas, Admin Wilayah dibatasi `regionScope`, dan Pengurus hanya untuk komunitasnya sendiri.
   */
  private async assertCanManage(komunitasId: string | null, actor: AuthUser): Promise<void> {
    if (!komunitasId) {
      if (actor.globalRole === 'SUPER_ADMIN' || (await isSuperAdmin(this.prisma, actor.id))) return;
      throw new ForbiddenException('Hanya Super Admin yang dapat mengelola katalog acuan platform');
    }
    if (actor.globalRole) {
      if (actor.globalRole === 'SUPER_ADMIN') return;
      const komunitas = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { kecamatan: true } });
      await assertAdminRegionScope(this.prisma, actor.id, komunitas?.kecamatan);
      return;
    }
    const isPengurus = actor.memberships.some((m) => m.komunitasId === komunitasId && m.role === 'PENGURUS');
    if (!isPengurus) {
      throw new ForbiddenException('Anda tidak memiliki akses petugas di komunitas ini');
    }
  }

  private async assertCategoryAllowed(komunitasId: string, category: WasteCatalogCategory): Promise<void> {
    const komunitas = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { facilities: true } });
    const allowed = new Set<string>(catalogCategoriesForFacilities(komunitas?.facilities ?? []));
    if (allowed.size > 0 && !allowed.has(category)) {
      throw new BadRequestException('Kategori tidak termasuk fasilitas aktif komunitas Anda');
    }
  }

  async create(dto: CreateCatalogItemDto, actor: AuthUser) {
    const komunitasId = dto.komunitasId ?? null;
    await this.assertCanManage(komunitasId, actor);
    // Admin global menambah jenis di katalog komunitas: alasan wajib (5..300), audit byAdmin, notifikasi Pengurus.
    const why = this.adminWhy(actor, komunitasId, dto.reason);

    // Postgres treats NULLs as distinct in @@unique([komunitasId, sku]), so a duplicate SKU
    // in the platform reference catalog (komunitasId = null) would NOT trip P2002 — guard it explicitly.
    const duplicate = await this.prisma.wasteCatalogItem.findFirst({ where: { komunitasId, sku: dto.sku } });
    if (duplicate) {
      throw new ConflictException('SKU sudah digunakan di katalog ini');
    }

    // S4 (Pengurus tahap 5): Pengurus hanya boleh menambah jenis di kategori fasilitas yang aktif di komunitasnya (sama seperti ubah kategori).
    if (komunitasId && !actor.globalRole) await this.assertCategoryAllowed(komunitasId, dto.category);

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const created = await tx.wasteCatalogItem.create({
          data: {
            komunitasId,
            sku: dto.sku,
            name: dto.name,
            category: dto.category,
            uom: dto.uom,
            exampleHints: dto.exampleHints,
            currentPrice: dto.currentPrice ?? null,
            status: dto.currentPrice == null ? 'PENDING' : 'ACTIVE',
            sourceRef: dto.sourceRef,
            priceTiers: dto.priceTiers ? dto.priceTiers.map((t) => ({ minQty: t.minQty, price: t.price })) : undefined
          }
        });
        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: 'CATALOG_ITEM_CREATED',
            entityType: 'WasteCatalogItem',
            entityId: created.id,
            komunitasId,
            diff: {
              sku: created.sku,
              name: created.name,
              category: created.category,
              uom: created.uom,
              status: created.status,
              price: created.currentPrice === null ? null : Number(created.currentPrice),
              ...(why ? { byAdmin: true, reason: why } : {})
            }
          }
        });
        return created;
      });
      await this.notifyAdminCatalog(actor, komunitasId, `penambahan jenis katalog ${result.name}`, why, result.id);
      return result;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new ConflictException('SKU sudah digunakan di katalog ini');
      }
      throw err;
    }
  }

  /**
   * Admin A3 (butir 8): Admin global mengubah katalog KOMUNITAS -> alasan 5..300 wajib, audit byAdmin, notifikasi Pengurus.
   * Katalog acuan (komunitasId null) dan pelaku non-Admin: tanpa alasan (null).
   */
  private adminWhy(actor: AuthUser, komunitasId: string | null, raw: string | undefined): string | null {
    return komunitasId && isAdminActor(actor) ? adminReason(actor, raw) : null;
  }

  private async notifyAdminCatalog(actor: AuthUser, komunitasId: string | null, what: string, why: string | null, itemId: string) {
    if (!komunitasId || !why) return;
    await notifyPengurusAdminChange(this.prisma, actor, komunitasId, what, why, {
      action: 'CATALOG_CHANGED_BY_ADMIN',
      catalogItemId: itemId
    });
  }

  async update(id: string, dto: UpdateCatalogItemDto, actor: AuthUser) {
    const item = await this.findOne(id);
    await this.assertCanManage(item.komunitasId, actor);
    const why = this.adminWhy(actor, item.komunitasId, dto.reason);

    const trimmedName = dto.name !== undefined ? dto.name.trim() : undefined;
    if (trimmedName !== undefined && !trimmedName) {
      throw new BadRequestException('Nama item wajib diisi');
    }

    // E7: pengurus hanya boleh memindahkan kategori item komunitasnya ke kategori fasilitas yang aktif di komunitas itu.
    if (item.komunitasId && dto.category && dto.category !== item.category && !actor.globalRole) {
      await this.assertCategoryAllowed(item.komunitasId, dto.category);
    }

    // T2 (Pengurus tahap 5, keputusan pemilik No. 13): satuan jenis yang sudah dipakai baris setoran tidak boleh diubah.
    if (dto.uom && dto.uom !== item.uom) {
      const used = await this.prisma.wasteTransactionLine.count({ where: { catalogItemId: id } });
      if (used > 0) throw new ConflictException(UOM_LOCKED_MESSAGE);
    }

    // R-5: mengaktifkan kembali item nonaktif. Item tanpa harga kembali PENDING (bukan ACTIVE tanpa harga); kategori yang diatur fasilitas
    // hanya boleh hidup lagi bila fasilitasnya aktif di komunitas (kalau tidak, sinkronisasi fasilitas akan mematikannya lagi).
    const reactivating = item.status === 'ARCHIVED' && !!dto.status && dto.status !== 'ARCHIVED';
    if (reactivating && item.komunitasId && (FACILITY_MANAGED_CATEGORIES as readonly string[]).includes(item.category)) {
      await this.assertCategoryAllowed(item.komunitasId, item.category);
    }
    const nextStatus = dto.status === 'ACTIVE' && item.currentPrice == null ? 'PENDING' : dto.status;

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.wasteCatalogItem.update({
        where: { id },
        data: {
          ...(trimmedName !== undefined ? { name: trimmedName } : {}),
          ...(dto.category ? { category: dto.category } : {}),
          ...(dto.uom ? { uom: dto.uom } : {}),
          ...(dto.exampleHints !== undefined ? { exampleHints: dto.exampleHints } : {}),
          ...(nextStatus
            ? {
                status: nextStatus,
                // Keputusan tim No. 41: pengarsipan manual oleh pengurus menandai manuallyDisabledAt agar sinkronisasi fasilitas tidak menghidupkannya lagi.
                manuallyDisabledAt: nextStatus === 'ARCHIVED' ? new Date() : null
              }
            : {})
        }
      });
      const diff = changedFields(
        item,
        { name: row.name, category: row.category, uom: row.uom, exampleHints: row.exampleHints, status: row.status },
        ['name', 'category', 'uom', 'exampleHints', 'status']
      );
      if (Object.keys(diff).length > 0) {
        const archived = diff.status?.to === 'ARCHIVED';
        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: archived ? 'CATALOG_ITEM_ARCHIVED' : 'CATALOG_ITEM_UPDATED',
            entityType: 'WasteCatalogItem',
            entityId: id,
            komunitasId: item.komunitasId,
            diff: { sku: item.sku, ...diff, ...(why ? { byAdmin: true, reason: why } : {}) } as Prisma.InputJsonValue
          }
        });
      }
      return row;
    });
    await this.notifyAdminCatalog(
      actor,
      item.komunitasId,
      dto.status === 'ARCHIVED' ? `pengarsipan jenis katalog ${item.name}` : `jenis katalog ${item.name}`,
      why,
      id
    );
    if (item.komunitasId === null && trimmedName && trimmedName !== item.name) {
      this.events?.emit(CATALOG_REFERENCE_RENAMED, { sku: item.sku });
    }
    return updated;
  }

  async updatePrice(id: string, dto: UpdatePriceDto, actor: AuthUser, now = new Date()) {
    const item = await this.findOne(id);
    await this.assertCanManage(item.komunitasId, actor);
    const why = this.adminWhy(actor, item.komunitasId, dto.reason);

    // Keputusan pemilik No. 11: "berlaku mulai". Masa depan = harga terjadwal; hari ini/sekarang = perilaku lama persis.
    const effectiveFrom = resolveEffectiveFrom(dto.effectiveFrom, now);
    if (effectiveFrom) return this.schedulePrice(item, dto, effectiveFrom, actor, why);

    // C09: harga yang sama tidak menulis baris riwayat (riwayat hanya mencatat perubahan harga).
    const priceChanged = item.currentPrice === null || Number(item.currentPrice) !== dto.price;
    const row = await this.prisma.$transaction(async (tx) => {
      if (priceChanged) {
        await tx.wasteCatalogPriceHistory.create({
          data: {
            itemId: id,
            // Keputusan tim No. 101: simpan null bila sebelumnya belum ada harga, bukan Rp 0.
            price: item.currentPrice,
            effectiveDate: new Date(),
            changedById: actor.id
          }
        });
      }

      const updated = await tx.wasteCatalogItem.update({
        where: { id },
        data: {
          currentPrice: dto.price,
          // S2: item ARCHIVED (dimatikan manual atau fasilitas mati) tidak boleh hidup lagi hanya karena harganya diubah.
          ...(item.status === 'ARCHIVED' ? {} : { status: 'ACTIVE' as const }),
          priceTiers: dto.priceTiers ? dto.priceTiers.map((t) => ({ minQty: t.minQty, price: t.price })) : undefined
        }
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'CATALOG_PRICE_CHANGED',
          entityType: 'WasteCatalogItem',
          entityId: id,
          komunitasId: item.komunitasId,
          diff: {
            sku: item.sku,
            price: { from: item.currentPrice === null ? null : Number(item.currentPrice), to: dto.price },
            effectiveDate: new Date().toISOString(),
            ...(why ? { byAdmin: true, reason: why } : {})
          }
        }
      });
      return updated;
    });
    await this.notifyAdminCatalog(actor, item.komunitasId, `harga ${item.name} menjadi ${formatRupiah(dto.price)}`, why, id);
    if (priceChanged) await this.notifyPriceChange(row, dto.price);
    return row;
  }

  /** Jadwal harga baru menggantikan jadwal aktif yang lama (satu jadwal aktif per item). Harga saat ini tidak berubah sampai `effectiveFrom`. */
  private async schedulePrice(
    item: { id: string; sku: string; komunitasId: string | null; currentPrice: Prisma.Decimal | null },
    dto: UpdatePriceDto,
    effectiveFrom: Date,
    actor: AuthUser,
    why: string | null = null
  ) {
    const scheduled = await this.prisma.$transaction(async (tx) => {
      const replaced = await tx.wasteCatalogScheduledPrice.findMany({
        where: { catalogItemId: item.id, appliedAt: null, cancelledAt: null },
        select: { id: true }
      });
      if (replaced.length > 0) {
        await tx.wasteCatalogScheduledPrice.updateMany({
          where: { id: { in: replaced.map((r) => r.id) } },
          data: { cancelledAt: new Date() }
        });
      }
      const created = await tx.wasteCatalogScheduledPrice.create({
        data: {
          catalogItemId: item.id,
          price: dto.price,
          priceTiers: dto.priceTiers ? dto.priceTiers.map((t) => ({ minQty: t.minQty, price: t.price })) : undefined,
          effectiveFrom,
          createdById: actor.id
        }
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'CATALOG_PRICE_SCHEDULED',
          entityType: 'WasteCatalogItem',
          entityId: item.id,
          komunitasId: item.komunitasId,
          diff: {
            sku: item.sku,
            price: { from: item.currentPrice === null ? null : Number(item.currentPrice), to: dto.price },
            effectiveFrom: effectiveFrom.toISOString(),
            replacedScheduleIds: replaced.map((r) => r.id),
            ...(why ? { byAdmin: true, reason: why } : {})
          }
        }
      });
      return created;
    });
    await this.notifyAdminCatalog(
      actor,
      item.komunitasId,
      `jadwal harga ${item.sku} menjadi ${formatRupiah(dto.price)} mulai ${effectiveFrom.toISOString().slice(0, 10)}`,
      why,
      item.id
    );
    const current = await this.prisma.wasteCatalogItem.findUniqueOrThrow({ where: { id: item.id } });
    return { ...current, scheduledPrice: this.toScheduled(scheduled) };
  }

  /** Membatalkan jadwal harga aktif satu item. Harga saat ini tidak berubah. */
  async cancelScheduledPrice(id: string, actor: AuthUser, reason?: string) {
    const item = await this.findOne(id);
    await this.assertCanManage(item.komunitasId, actor);
    const why = this.adminWhy(actor, item.komunitasId, reason);
    const active = await this.prisma.wasteCatalogScheduledPrice.findFirst({
      where: { catalogItemId: id, appliedAt: null, cancelledAt: null }
    });
    if (!active) throw new NotFoundException('Tidak ada harga terjadwal untuk jenis ini');
    await this.prisma.$transaction(async (tx) => {
      const claim = await tx.wasteCatalogScheduledPrice.updateMany({
        where: { id: active.id, appliedAt: null, cancelledAt: null },
        data: { cancelledAt: new Date() }
      });
      if (claim.count === 0) throw new ConflictException('Harga terjadwal sudah diterapkan atau dibatalkan');
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'CATALOG_PRICE_SCHEDULE_CANCELLED',
          entityType: 'WasteCatalogItem',
          entityId: id,
          komunitasId: item.komunitasId,
          diff: {
            sku: item.sku,
            price: Number(active.price),
            effectiveFrom: active.effectiveFrom.toISOString(),
            ...(why ? { byAdmin: true, reason: why } : {})
          }
        }
      });
    });
    await this.notifyAdminCatalog(actor, item.komunitasId, `pembatalan jadwal harga ${item.name}`, why, id);
    return { cancelled: true };
  }

  /** Hard-delete a catalog item. Refused once it has been used on a deposit line — that
   * history must keep pointing at it, so an in-use item should be archived via status. */
  async remove(id: string, actor: AuthUser, reason?: string) {
    const item = await this.findOne(id);
    await this.assertCanManage(item.komunitasId, actor);
    const why = this.adminWhy(actor, item.komunitasId, reason);
    const usedLines = await this.prisma.wasteTransactionLine.count({ where: { catalogItemId: id } });
    if (usedLines > 0) {
      throw new ConflictException('Item ini sudah dipakai pada transaksi setoran, jadi tidak bisa dihapus.');
    }
    // price history rows cascade-delete via the schema relation.
    await this.prisma.$transaction(async (tx) => {
      await tx.wasteCatalogItem.delete({ where: { id } });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'CATALOG_ITEM_DELETED',
          entityType: 'WasteCatalogItem',
          entityId: id,
          komunitasId: item.komunitasId,
          diff: { sku: item.sku, name: item.name, category: item.category, ...(why ? { byAdmin: true, reason: why } : {}) }
        }
      });
    });
    await this.notifyAdminCatalog(actor, item.komunitasId, `penghapusan jenis katalog ${item.name}`, why, id);
    return { removed: true };
  }

  async priceHistory(id: string, actor: AuthUser, page = 1, pageSize = 20) {
    const found = await this.findOne(id);
    await this.assertCanReadItem(found, actor);
    const [rows, total, scheduled] = await Promise.all([
      this.prisma.wasteCatalogPriceHistory.findMany({
        where: { itemId: id },
        skip: (page - 1) * pageSize,
        take: pageSize,
        orderBy: { effectiveDate: 'desc' },
        include: { changedBy: { select: { name: true } } }
      }),
      this.prisma.wasteCatalogPriceHistory.count({ where: { itemId: id } }),
      this.prisma.wasteCatalogScheduledPrice.findFirst({
        where: { catalogItemId: id, appliedAt: null, cancelledAt: null },
        include: { createdBy: { select: { name: true } } }
      })
    ]);
    // S14: nama pelaku perubahan (changedByName; null bila tidak tercatat). `scheduled` = jadwal aktif ("Terjadwal"), null bila tidak ada.
    const items = rows.map(({ changedBy, ...r }) => ({ ...r, changedByName: changedBy?.name ?? null }));
    return { items, total, page, pageSize, scheduled: scheduled ? this.toScheduled(scheduled, scheduled.createdBy.name) : null };
  }

  /**
   * Price timeline as "price in effect since <date>" points, oldest first. History rows store the
   * *previous* price stamped with the moment it was replaced, so the timeline is rebuilt by shifting:
   * the first row's price applied from item creation, each later price from the prior row's change
   * date, and the item's current price from the last change. A 0 price (set while the item was still
   * pending) is not a real price and is skipped.
   */
  async priceTimeline(id: string, actor: AuthUser) {
    const item = await this.findOne(id);
    await this.assertCanReadItem(item, actor);
    const rows = await this.prisma.wasteCatalogPriceHistory.findMany({
      where: { itemId: id },
      orderBy: { effectiveDate: 'asc' }
    });

    const points: { date: Date; price: number }[] = rows
      .map((row, i) => ({
        date: i === 0 ? item.createdAt : rows[i - 1].effectiveDate,
        price: row.price === null ? 0 : Number(row.price)
      }))
      .filter((p) => p.price > 0);
    if (item.currentPrice !== null) {
      points.push({ date: rows.length > 0 ? rows[rows.length - 1].effectiveDate : item.createdAt, price: Number(item.currentPrice) });
    }
    const scheduled = await this.prisma.wasteCatalogScheduledPrice.findFirst({
      where: { catalogItemId: id, appliedAt: null, cancelledAt: null },
      include: { createdBy: { select: { name: true } } }
    });
    // `scheduled` terpisah dari `items` (harga yang belum berlaku, tampil "Terjadwal").
    return {
      items: points.filter((p) => p.price > 0),
      scheduled: scheduled ? this.toScheduled(scheduled, scheduled.createdBy.name) : null
    };
  }

  /**
   * Harga katalog per satuan yang berlaku pada waktu `at` (K10, PR 2). Riwayat menyimpan harga LAMA dengan `effectiveDate` = saat
   * perubahan, jadi harga pada `at` = harga baris riwayat pertama yang `effectiveDate > at`; bila tidak ada, `currentPrice`.
   * Tidak menebak: `price` null (dengan alasan) bila item tidak ada, `at` lebih tua dari `createdAt` item (riwayat harga belum ada),
   * atau harga kosong/0 (item masih menunggu harga). `priceTiers` diabaikan (K10d).
   */
  async priceAtDetailed(
    itemIds: string[],
    at: Date,
    komunitasId?: string
  ): Promise<
    Map<
      string,
      { price: number | null; reason: 'OK' | 'ITEM_TIDAK_DITEMUKAN' | 'HARGA_KOSONG' | 'TANGGAL_SEBELUM_RIWAYAT_HARGA'; uom?: string }
    >
  > {
    const ids = [...new Set(itemIds)];
    const result = new Map<
      string,
      { price: number | null; reason: 'OK' | 'ITEM_TIDAK_DITEMUKAN' | 'HARGA_KOSONG' | 'TANGGAL_SEBELUM_RIWAYAT_HARGA'; uom?: string }
    >();
    if (ids.length === 0) return result;
    // Harga terjadwal yang sudah jatuh tempo diterapkan dulu agar penilaian membaca riwayat yang lengkap (setoran lama tidak dihitung ulang).
    await this.applyDueScheduledPrices({ itemIds: ids });
    const [items, history] = await Promise.all([
      this.prisma.wasteCatalogItem.findMany({
        where: { id: { in: ids } },
        select: { id: true, currentPrice: true, createdAt: true, komunitasId: true, uom: true }
      }),
      this.prisma.wasteCatalogPriceHistory.findMany({ where: { itemId: { in: ids } }, orderBy: { effectiveDate: 'asc' } })
    ]);
    const byId = new Map(items.map((i) => [i.id, i]));
    for (const id of ids) {
      const item = byId.get(id);
      // Item milik komunitas LAIN diperlakukan seperti tidak ada (katalog acuan platform, komunitasId null, tetap boleh).
      if (!item || (komunitasId !== undefined && item.komunitasId !== null && item.komunitasId !== komunitasId)) {
        result.set(id, { price: null, reason: 'ITEM_TIDAK_DITEMUKAN' });
        continue;
      }
      if (at < item.createdAt) {
        result.set(id, { price: null, reason: 'TANGGAL_SEBELUM_RIWAYAT_HARGA', uom: item.uom });
        continue;
      }
      const next = history.find((h) => h.itemId === id && h.effectiveDate > at);
      const raw = next ? (next.price === null ? null : Number(next.price)) : item.currentPrice === null ? null : Number(item.currentPrice);
      result.set(
        id,
        raw !== null && raw > 0 ? { price: raw, reason: 'OK', uom: item.uom } : { price: null, reason: 'HARGA_KOSONG', uom: item.uom }
      );
    }
    return result;
  }

  /** Nama katalog acuan (komunitasId null) per kode (`sku`). Hanya kode dan nama; harga TIDAK ikut (dipakai tampilan publik Pengetahuan). */
  async referenceNamesByCode(codes: string[]): Promise<Map<string, string>> {
    if (codes.length === 0) return new Map();
    const rows = await this.prisma.wasteCatalogItem.findMany({
      where: { sku: { in: [...new Set(codes)] }, komunitasId: null },
      select: { sku: true, name: true }
    });
    return new Map(rows.map((r) => [r.sku, r.name]));
  }

  async priceAt(itemIds: string[], at: Date): Promise<Map<string, number | null>> {
    const detailed = await this.priceAtDetailed(itemIds, at);
    return new Map([...detailed].map(([id, d]) => [id, d.price]));
  }

  /**
   * Reconciles a komunitas's own catalog with the waste facilities it currently has enabled
   * (the mapping lives in FACILITY_CATALOG_CATEGORIES):
   *   - a category that just became reachable and holds no items yet is seeded with a copy of
   *     the platform reference catalog (komunitasId = null) rows for that category;
   *   - items whose category is no longer reachable from any enabled facility are moved to
   *     ARCHIVED — never deleted, so deposit history keeps resolving them;
   *   - re-enabling the facility flips those archived items back to ACTIVE/PENDING.
   * Idempotent: only real deltas are written, so it is safe to call after every facilities
   * change. Runs outside the caller's transaction on purpose — a catalog hiccup must not
   * roll back the facilities edit itself; re-saving reconciles again.
   */
  async syncCatalogWithFacilities(komunitasId: string, facilities: WasteFacility[]) {
    const activeCategories = new Set<string>(catalogCategoriesForFacilities(facilities));
    const facilityManaged = new Set<string>(FACILITY_MANAGED_CATEGORIES);

    const existing = await this.prisma.wasteCatalogItem.findMany({ where: { komunitasId } });
    const categoriesWithItems = new Set<string>(existing.map((item) => item.category));

    // 1. Seed newly-reachable categories that the komunitas has nothing in yet.
    const emptyNewCategories = [...activeCategories].filter((category) => !categoriesWithItems.has(category));
    if (emptyNewCategories.length > 0) {
      const referenceItems = await this.prisma.wasteCatalogItem.findMany({
        where: {
          komunitasId: null,
          category: { in: emptyNewCategories as WasteCatalogCategory[] },
          status: { not: 'ARCHIVED' }
        }
      });
      const takenSkus = new Set(existing.map((item) => item.sku));
      const seedData = referenceItems
        .filter((item) => !takenSkus.has(item.sku))
        .map((item) => ({
          komunitasId,
          sku: item.sku,
          name: item.name,
          category: item.category,
          uom: item.uom,
          exampleHints: item.exampleHints,
          currentPrice: item.currentPrice,
          status: item.currentPrice == null ? CatalogItemStatus.PENDING : CatalogItemStatus.ACTIVE,
          priceTiers: item.priceTiers ?? undefined,
          sourceRef: item.sourceRef ?? 'Seed otomatis dari fasilitas'
        }));
      if (seedData.length > 0) {
        await this.prisma.wasteCatalogItem.createMany({ data: seedData });
      }
    }

    // 2. Archive items whose facility-driven category no enabled facility keeps reachable.
    //    Categories outside FACILITY_MANAGED_CATEGORIES (LAIN) are left untouched.
    const toArchiveIds = existing
      .filter((item) => item.status !== 'ARCHIVED' && facilityManaged.has(item.category) && !activeCategories.has(item.category))
      .map((item) => item.id);
    if (toArchiveIds.length > 0) {
      await this.prisma.wasteCatalogItem.updateMany({ where: { id: { in: toArchiveIds } }, data: { status: 'ARCHIVED' } });
    }

    // 3. Revive items whose category is reachable again after a facility was re-enabled.
    // Keputusan tim No. 41: item yang dimatikan manual oleh pengurus (manuallyDisabledAt != null) tidak boleh hidup lagi sendiri.
    const toRevive = existing.filter(
      (item) => item.status === 'ARCHIVED' && item.manuallyDisabledAt === null && activeCategories.has(item.category)
    );
    for (const item of toRevive) {
      await this.prisma.wasteCatalogItem.update({
        where: { id: item.id },
        data: { status: item.currentPrice == null ? 'PENDING' : 'ACTIVE' }
      });
    }
  }

  /**
   * Keputusan tim No. 80: salin daftar harga acuan platform otomatis saat komunitas disetujui.
   * Idempoten: bila komunitas sudah memiliki item katalog, kategori/SKU yang ada tidak ditimpa.
   * Bila fasilitas dipilih, menyalin kategori fasilitas tersebut; bila belum memilih fasilitas dan katalog kosong, menyalin semua item acuan aktif.
   */
  async seedDefaultFromReference(komunitasId: string, facilities: WasteFacility[]): Promise<void> {
    if (facilities.length > 0) {
      await this.syncCatalogWithFacilities(komunitasId, facilities);
      return;
    }
    const existingCount = await this.prisma.wasteCatalogItem.count({ where: { komunitasId } });
    if (existingCount > 0) return;
    const referenceItems = await this.prisma.wasteCatalogItem.findMany({
      where: { komunitasId: null, status: { not: 'ARCHIVED' } }
    });
    if (referenceItems.length === 0) return;
    await this.prisma.wasteCatalogItem.createMany({
      data: referenceItems.map((item) => ({
        komunitasId,
        sku: item.sku,
        name: item.name,
        category: item.category,
        uom: item.uom,
        exampleHints: item.exampleHints,
        currentPrice: item.currentPrice,
        status: item.currentPrice == null ? CatalogItemStatus.PENDING : CatalogItemStatus.ACTIVE,
        priceTiers: item.priceTiers ?? undefined,
        sourceRef: item.sourceRef ?? 'Salinan otomatis daftar harga acuan'
      }))
    });
  }
}
