import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { komunitasInRegion, assertNotAdminWilayah, regionScopeForActor } from '../common/admin-wilayah';
import { adminReason, notifyPengurusAdminChange, withAdminMark } from '../common/admin-ubah-data';
import { assertAdminRegionForKomunitas } from '../common/super-admin';
import { round2 } from '../common/report-metrics';
import { escapeLike } from '../knowledge-hub/knowledge-hub.service';
import {
  KOMUNITAS_DEFAULTS,
  KOMUNITAS_DEFAULTS_BOUNDS,
  KOMUNITAS_DEFAULTS_SETTING_KEY,
  KOMUNITAS_DEFAULT_KEYS,
  loadKomunitasDefaults,
  parseKomunitasDefault,
  type KomunitasDefaults
} from '../komunitas/komunitas-defaults';
import { PrismaService } from '../prisma/prisma.service';
import { pagingOf, parseOptionalRange } from './admin-range';

const ORDER_STATUSES = ['PENDING', 'CONFIRMED', 'COMPLETED', 'REJECTED', 'CANCELLED'] as const;
const PRODUCT_STATUSES = ['DRAFT', 'ACTIVE', 'INACTIVE'] as const;
const SALE_CHANNELS = ['BANK_SAMPAH_INDUK', 'PENGEPUL'] as const;
const SALE_STATUSES = ['ACTIVE', 'CANCELLED'] as const;
const OPEN_ORDER = ['PENDING', 'CONFIRMED'];
const HOUR_MS = 3_600_000;

function oneOf<T extends string>(raw: string | undefined, allowed: readonly T[], label: string): T | undefined {
  const v = (raw ?? '').trim();
  if (!v) return undefined;
  if (!(allowed as readonly string[]).includes(v)) throw new BadRequestException(`${label} harus salah satu dari: ${allowed.join(', ')}`);
  return v as T;
}

function boolOf(raw: string | boolean | undefined, label: string): boolean | undefined {
  if (raw === undefined || raw === '') return undefined;
  if (raw === true || raw === 'true' || raw === '1') return true;
  if (raw === false || raw === 'false' || raw === '0') return false;
  throw new BadRequestException(`${label} harus true atau false`);
}

function dateOnly(raw: string | undefined, label: string): string | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(new Date(`${v}T00:00:00Z`).getTime())) {
    throw new BadRequestException(`${label} harus berformat YYYY-MM-DD`);
  }
  return v;
}

export interface AdminOrdersQuery {
  status?: string;
  komunitasId?: string;
  dateFrom?: string;
  dateTo?: string;
  sort?: string;
  page?: unknown;
  pageSize?: unknown;
}
export interface AdminProductsQuery {
  status?: string;
  komunitasId?: string;
  fromProcessing?: string;
  search?: string;
  page?: unknown;
  pageSize?: unknown;
}
export interface AdminProcessingQuery {
  komunitasId?: string;
  typeId?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  page?: unknown;
  pageSize?: unknown;
}
export interface AdminSalesQuery {
  komunitasId?: string;
  channel?: string;
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
  page?: unknown;
  pageSize?: unknown;
}

/**
 * Admin A5 (13 Des 2026): daftar lintas komunitas untuk Pasar, Olahan, Penjualan, moderasi produk, dan bawaan platform.
 * Semua dipagari wilayah (Admin Wilayah hanya komunitas sewilayah; REGIONAL_ADMIN tanpa wilayah 403; komunitasId di luar wilayah 403).
 * Hanya BACA kecuali: PATCH status produk (moderasi, beralasan) dan PUT bawaan platform (Super Admin).
 */
@Injectable()
export class AdminA5Service {
  constructor(private readonly prisma: PrismaService) {}

  /** Pagar komunitasId dari query: 403 bila di luar wilayah. Mengembalikan wilayah aktor (null = tanpa batas). */
  private async scope(actor: AuthUser, komunitasId?: string): Promise<string | null> {
    const region = await regionScopeForActor(this.prisma, actor.id);
    if (komunitasId) await assertAdminRegionForKomunitas(this.prisma, actor, komunitasId);
    return region;
  }

  // ---------- Pasar: pesanan ----------
  private orderWhere(region: string | null, q: AdminOrdersQuery): Prisma.MarketOrderWhereInput {
    const status = oneOf(q.status, ORDER_STATUSES, 'status');
    const { from, to } = parseOptionalRange(q.dateFrom, q.dateTo);
    return {
      ...(region ? { komunitas: komunitasInRegion(region) } : {}),
      ...(q.komunitasId ? { komunitasId: q.komunitasId } : {}),
      ...(status ? { status } : {}),
      ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {})
    };
  }

  private async orderRows(
    where: Prisma.MarketOrderWhereInput,
    orderBy: Prisma.MarketOrderOrderByWithRelationInput[],
    skip: number,
    take: number,
    now: Date
  ) {
    const rows = await this.prisma.marketOrder.findMany({
      where,
      orderBy,
      skip,
      take,
      include: {
        komunitas: { select: { name: true } },
        lines: {
          select: {
            productName: true,
            qty: true,
            product: { select: { ownerType: true, ownerMembership: { select: { user: { select: { name: true } } } } } }
          }
        }
      }
    });
    return rows.map((o) => {
      const open = OPEN_ORDER.includes(o.status);
      const owners = new Set<string>();
      for (const l of o.lines) {
        owners.add(l.product.ownerType === 'ANGGOTA' ? (l.product.ownerMembership?.user.name ?? 'Anggota') : o.komunitas.name);
      }
      return {
        id: o.id,
        orderNumber: o.orderNumber,
        komunitasId: o.komunitasId,
        komunitasName: o.komunitas.name,
        buyerName: o.buyerName,
        status: o.status,
        total: Number(o.totalAmount),
        jumlahBaris: o.lines.length,
        // Umur hanya bermakna untuk pesanan yang masih terbuka (PENDING/CONFIRMED); pesanan selesai/ditutup = null.
        ageHours: open ? Math.round(((now.getTime() - o.createdAt.getTime()) / HOUR_MS) * 10) / 10 : null,
        pemilikProduk: [...owners].sort((a, b) => a.localeCompare(b, 'id')),
        note: o.note,
        statusReason: o.statusReason,
        createdAt: o.createdAt.toISOString(),
        confirmedAt: o.confirmedAt?.toISOString() ?? null,
        completedAt: o.completedAt?.toISOString() ?? null,
        rejectedAt: o.rejectedAt?.toISOString() ?? null,
        cancelledAt: o.cancelledAt?.toISOString() ?? null
      };
    });
  }

  /** sort=umur: terlama dulu (createdAt naik); selain itu terbaru dulu. */
  async listOrders(actor: AuthUser, q: AdminOrdersQuery, now = new Date()) {
    const region = await this.scope(actor, q.komunitasId);
    const where = this.orderWhere(region, q);
    const { page, pageSize } = pagingOf(q.page, q.pageSize);
    if (q.sort && q.sort !== 'umur' && q.sort !== 'terbaru') throw new BadRequestException('sort harus salah satu dari: umur, terbaru');
    const orderBy: Prisma.MarketOrderOrderByWithRelationInput[] =
      q.sort === 'umur' ? [{ createdAt: 'asc' }, { id: 'asc' }] : [{ createdAt: 'desc' }, { id: 'desc' }];
    const [total, items] = await Promise.all([
      this.prisma.marketOrder.count({ where }),
      this.orderRows(where, orderBy, (page - 1) * pageSize, pageSize, now)
    ]);
    return { items, total, page, pageSize };
  }

  /** Untuk ekspor: sampai `limit` baris, terbaru dulu. */
  async exportOrders(actor: AuthUser, q: AdminOrdersQuery, limit: number, now = new Date()) {
    const region = await this.scope(actor, q.komunitasId);
    return this.orderRows(this.orderWhere(region, q), [{ createdAt: 'desc' }, { id: 'desc' }], 0, limit, now);
  }

  // ---------- Pasar: produk ----------
  async listProducts(actor: AuthUser, q: AdminProductsQuery) {
    const region = await this.scope(actor, q.komunitasId);
    const status = oneOf(q.status, PRODUCT_STATUSES, 'status');
    const fromProcessing = boolOf(q.fromProcessing, 'fromProcessing');
    const text = (q.search ?? '').trim();
    const where: Prisma.MarketProductWhereInput = {
      ...(region ? { komunitas: komunitasInRegion(region) } : {}),
      ...(q.komunitasId ? { komunitasId: q.komunitasId } : {}),
      ...(status ? { status } : {}),
      ...(fromProcessing !== undefined ? { fromProcessing } : {}),
      ...(text
        ? {
            OR: [
              { name: { contains: escapeLike(text), mode: 'insensitive' } },
              { komunitas: { name: { contains: escapeLike(text), mode: 'insensitive' } } },
              { ownerMembership: { user: { name: { contains: escapeLike(text), mode: 'insensitive' } } } }
            ]
          }
        : {})
    };
    const { page, pageSize } = pagingOf(q.page, q.pageSize);
    const [total, rows] = await Promise.all([
      this.prisma.marketProduct.count({ where }),
      this.prisma.marketProduct.findMany({
        where,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          komunitas: { select: { name: true } },
          ownerMembership: { select: { user: { select: { name: true } } } }
        }
      })
    ]);
    return {
      items: rows.map((p) => ({
        id: p.id,
        name: p.name,
        komunitasId: p.komunitasId,
        komunitasName: p.komunitas.name,
        category: p.category,
        unit: p.unit,
        price: Number(p.price),
        stock: p.stock,
        status: p.status,
        fromProcessing: p.fromProcessing,
        ownerType: p.ownerType,
        ownerName: p.ownerType === 'ANGGOTA' ? (p.ownerMembership?.user.name ?? null) : p.komunitas.name,
        photoUrl: p.photoUrl,
        updatedAt: p.updatedAt.toISOString()
      })),
      total,
      page,
      pageSize
    };
  }

  /**
   * Moderasi produk (A5-D1): Admin hanya menonaktifkan/mengaktifkan kembali (ACTIVE <-> INACTIVE). Alasan wajib 5..300, audit byAdmin,
   * notifikasi ke Pengurus dan pemilik produk (anggota). Produk DRAFT tidak dapat diaktifkan Admin (409) dan status pesanan tidak disentuh.
   */
  async setProductStatus(actor: AuthUser, id: string, body: { status?: unknown; reason?: unknown }) {
    const status = oneOf(typeof body?.status === 'string' ? body.status : undefined, ['ACTIVE', 'INACTIVE'] as const, 'status');
    if (!status) throw new BadRequestException('status wajib diisi: ACTIVE atau INACTIVE');
    const product = await this.prisma.marketProduct.findUnique({
      where: { id },
      include: { ownerMembership: { select: { userId: true } } }
    });
    if (!product) throw new NotFoundException('Produk tidak ditemukan');
    await assertAdminRegionForKomunitas(this.prisma, actor, product.komunitasId);
    const reason = adminReason(actor, typeof body.reason === 'string' ? body.reason : undefined) as string;
    if (product.status === 'DRAFT') throw new ConflictException('Produk ini masih draf milik Pengurus, jadi tidak dapat diubah Admin');
    if (product.status === status) {
      throw new ConflictException(`Produk sudah ${status === 'ACTIVE' ? 'aktif' : 'nonaktif'}`);
    }
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.marketProduct.updateMany({ where: { id, status: product.status }, data: { status } });
      if (claimed.count !== 1) throw new ConflictException('Status produk baru saja berubah. Muat ulang lalu coba lagi');
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: status === 'INACTIVE' ? 'MARKET_PRODUCT_DEACTIVATED' : 'MARKET_PRODUCT_REACTIVATED',
          entityType: 'MarketProduct',
          entityId: id,
          komunitasId: product.komunitasId,
          diff: withAdminMark(actor, { name: product.name, from: product.status, to: status, reason })
        }
      });
    });
    const verb = status === 'INACTIVE' ? 'penonaktifan' : 'pengaktifan kembali';
    await notifyPengurusAdminChange(this.prisma, actor, product.komunitasId, `status produk Pasar "${product.name}" (${verb})`, reason, {
      action: 'MARKET_PRODUCT_STATUS',
      productId: id,
      status
    });
    const ownerUser = product.ownerMembership?.userId;
    if (ownerUser && ownerUser !== actor.id) {
      try {
        const pengurusIds = new Set(
          (
            await this.prisma.komunitasMembership.findMany({
              where: { komunitasId: product.komunitasId, role: 'PENGURUS', status: 'ACTIVE' },
              select: { userId: true }
            })
          ).map((m) => m.userId)
        );
        // Pemilik yang juga Pengurus sudah dinotifikasi di atas.
        if (!pengurusIds.has(ownerUser)) {
          await this.prisma.notification.create({
            data: {
              userId: ownerUser,
              type: 'SYSTEM',
              title: status === 'INACTIVE' ? 'Produk Anda dinonaktifkan Admin' : 'Produk Anda diaktifkan kembali Admin',
              body: `Produk "${product.name}" ${status === 'INACTIVE' ? 'dinonaktifkan' : 'diaktifkan kembali'} oleh Admin. Alasan: ${reason}`,
              metadata: {
                kind: 'ADMIN_CHANGE',
                byAdmin: true,
                komunitasId: product.komunitasId,
                action: 'MARKET_PRODUCT_STATUS',
                productId: id,
                status
              } as never
            }
          });
        }
      } catch (err) {
        console.error(`[admin-a5] gagal mengirim notifikasi pemilik produk: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { id, status, previousStatus: product.status };
  }

  // ---------- Olahan: catatan ----------
  private processingWhere(region: string | null, q: AdminProcessingQuery): Prisma.ProcessingRecordWhereInput {
    const from = dateOnly(q.dateFrom, 'dateFrom');
    const to = dateOnly(q.dateTo, 'dateTo');
    if (from && to && from > to) throw new BadRequestException('dateFrom tidak boleh melewati dateTo');
    const text = (q.search ?? '').trim();
    return {
      deletedAt: null,
      ...(region ? { komunitas: komunitasInRegion(region) } : {}),
      ...(q.komunitasId ? { komunitasId: q.komunitasId } : {}),
      ...(q.typeId ? { typeId: q.typeId } : {}),
      ...(from || to
        ? {
            recordedOn: {
              ...(from ? { gte: new Date(`${from}T00:00:00.000Z`) } : {}),
              ...(to ? { lte: new Date(`${to}T00:00:00.000Z`) } : {})
            }
          }
        : {}),
      ...(text
        ? {
            OR: [
              { note: { contains: escapeLike(text), mode: 'insensitive' } },
              { type: { name: { contains: escapeLike(text), mode: 'insensitive' } } },
              { recordedByMembership: { user: { name: { contains: escapeLike(text), mode: 'insensitive' } } } },
              { komunitas: { name: { contains: escapeLike(text), mode: 'insensitive' } } }
            ]
          }
        : {})
    };
  }

  private async processingRows(where: Prisma.ProcessingRecordWhereInput, skip: number, take: number) {
    const rows = await this.prisma.processingRecord.findMany({
      where,
      orderBy: [{ recordedOn: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take,
      include: {
        komunitas: { select: { name: true } },
        type: { select: { name: true, unit: true } },
        recordedByMembership: { select: { id: true, memberCode: true, user: { select: { name: true } } } },
        productLinks: { select: { productId: true, usedKg: true } }
      }
    });
    return rows.map((r) => {
      const usedCents = r.productLinks.reduce((s, l) => s + Math.round(Number(l.usedKg) * 100), 0);
      const qtyCents = Math.round(Number(r.quantityKg) * 100);
      return {
        id: r.id,
        komunitasId: r.komunitasId,
        komunitasName: r.komunitas.name,
        typeId: r.typeId,
        typeName: r.type.name,
        unit: r.type.unit,
        quantityKg: Number(r.quantityKg),
        // Sisa kg: usedKg = total yang dipakai produk Pasar; sisaKg = quantityKg - usedKg (sama dengan endpoint per komunitas).
        usedKg: usedCents / 100,
        sisaKg: Math.max(0, qtyCents - usedCents) / 100,
        jumlahProduk: r.productLinks.length,
        recordedOn: r.recordedOn.toISOString().slice(0, 10),
        note: r.note,
        correctedAt: r.correctedAt?.toISOString() ?? null,
        createdAt: r.createdAt.toISOString(),
        dicatatOleh: {
          membershipId: r.recordedByMembership.id,
          name: r.recordedByMembership.user.name,
          memberCode: r.recordedByMembership.memberCode
        }
      };
    });
  }

  async listProcessingRecords(actor: AuthUser, q: AdminProcessingQuery) {
    const region = await this.scope(actor, q.komunitasId);
    const where = this.processingWhere(region, q);
    const { page, pageSize } = pagingOf(q.page, q.pageSize);
    const [total, items, agg] = await Promise.all([
      this.prisma.processingRecord.count({ where }),
      this.processingRows(where, (page - 1) * pageSize, pageSize),
      this.prisma.processingRecord.aggregate({ where, _sum: { quantityKg: true } })
    ]);
    return { items, total, page, pageSize, ringkasan: { totalKg: round2(Number(agg._sum.quantityKg ?? 0)) } };
  }

  async exportProcessingRecords(actor: AuthUser, q: AdminProcessingQuery, limit: number) {
    const region = await this.scope(actor, q.komunitasId);
    return this.processingRows(this.processingWhere(region, q), 0, limit);
  }

  // ---------- Penjualan ----------
  async listSales(actor: AuthUser, q: AdminSalesQuery) {
    const region = await this.scope(actor, q.komunitasId);
    const channel = oneOf(q.channel, SALE_CHANNELS, 'channel');
    const status = oneOf(q.status, SALE_STATUSES, 'status');
    const from = dateOnly(q.dateFrom, 'dateFrom');
    const to = dateOnly(q.dateTo, 'dateTo');
    if (from && to && from > to) throw new BadRequestException('dateFrom tidak boleh melewati dateTo');
    const text = (q.search ?? '').trim();
    const base: Prisma.SaleWhereInput = {
      ...(region ? { komunitas: komunitasInRegion(region) } : {}),
      ...(q.komunitasId ? { komunitasId: q.komunitasId } : {}),
      ...(channel ? { channel } : {}),
      ...(from || to
        ? {
            soldAt: { ...(from ? { gte: new Date(`${from}T00:00:00.000Z`) } : {}), ...(to ? { lte: new Date(`${to}T00:00:00.000Z`) } : {}) }
          }
        : {}),
      ...(text
        ? {
            OR: [
              { buyerName: { contains: escapeLike(text), mode: 'insensitive' } },
              { note: { contains: escapeLike(text), mode: 'insensitive' } },
              { komunitas: { name: { contains: escapeLike(text), mode: 'insensitive' } } }
            ]
          }
        : {})
    };
    const where: Prisma.SaleWhereInput = { ...base, ...(status ? { status } : {}) };
    const { page, pageSize } = pagingOf(q.page, q.pageSize);
    const [total, rows, agg, kg] = await Promise.all([
      this.prisma.sale.count({ where }),
      this.prisma.sale.findMany({
        where,
        orderBy: [{ soldAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: { komunitas: { select: { name: true } }, lines: { select: { quantityKg: true } } }
      }),
      this.prisma.sale.aggregate({ where: { ...base, status: 'ACTIVE' }, _sum: { totalValue: true }, _count: { _all: true } }),
      this.prisma.saleLine.aggregate({ where: { sale: { ...base, status: 'ACTIVE' } }, _sum: { quantityKg: true } })
    ]);
    const creators = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.createdById))] } },
      select: { id: true, name: true }
    });
    const nameOf = new Map(creators.map((u) => [u.id, u.name]));
    return {
      items: rows.map((s) => ({
        id: s.id,
        komunitasId: s.komunitasId,
        komunitasName: s.komunitas.name,
        channel: s.channel,
        buyerName: s.buyerName,
        soldAt: s.soldAt.toISOString().slice(0, 10),
        note: s.note,
        totalValue: Number(s.totalValue),
        totalKg: round2(s.lines.reduce((a, l) => a + Number(l.quantityKg), 0)),
        jumlahBaris: s.lines.length,
        status: s.status,
        cancelReason: s.cancelReason,
        cancelledAt: s.cancelledAt?.toISOString() ?? null,
        createdAt: s.createdAt.toISOString(),
        dicatatOleh: nameOf.get(s.createdById) ?? null
      })),
      total,
      page,
      pageSize,
      // Ringkasan penjualan AKTIF di bawah filter yang sama (status diabaikan).
      ringkasan: {
        penjualan: agg._count._all,
        totalValue: Number(agg._sum.totalValue ?? 0),
        totalKg: round2(Number(kg._sum.quantityKg ?? 0))
      }
    };
  }

  // ---------- Bawaan platform ----------
  async getPlatformDefaults(actor: AuthUser) {
    await regionScopeForActor(this.prisma, actor.id); // 403 untuk Admin Wilayah tanpa wilayah
    const [values, row] = await Promise.all([
      loadKomunitasDefaults(this.prisma),
      this.prisma.appSetting.findUnique({ where: { key: KOMUNITAS_DEFAULTS_SETTING_KEY } })
    ]);
    return {
      values,
      defaults: KOMUNITAS_DEFAULTS,
      bounds: KOMUNITAS_DEFAULTS_BOUNDS,
      updatedAt: row?.updatedAt ?? null,
      updatedById: row?.updatedById ?? null
    };
  }

  /**
   * Ubah sebagian bawaan (hanya Super Admin; alasan wajib 5..300; audit dengan diff). Berlaku untuk komunitas yang didaftarkan SESUDAH
   * perubahan; komunitas yang sudah ada tidak diubah.
   */
  async putPlatformDefaults(actor: AuthUser, body: Record<string, unknown>) {
    await assertNotAdminWilayah(this.prisma, actor.id, 'Bawaan platform hanya dapat diubah Super Admin.');
    const { reason: rawReason, ...rest } = body ?? {};
    const unknown = Object.keys(rest).filter((k) => !(KOMUNITAS_DEFAULT_KEYS as string[]).includes(k));
    if (unknown.length) throw new BadRequestException(`Kunci tidak dikenal: ${unknown.join(', ')}`);
    const given = KOMUNITAS_DEFAULT_KEYS.filter((k) => rest[k] !== undefined);
    if (given.length === 0) throw new BadRequestException('Tidak ada bawaan yang diubah');
    const reason = adminReason(actor, typeof rawReason === 'string' ? rawReason : undefined) as string;
    const before = await loadKomunitasDefaults(this.prisma);
    const next: KomunitasDefaults = { ...before };
    for (const k of given) (next as unknown as Record<string, number | null>)[k] = parseKomunitasDefault(k, rest[k]);
    const changed = given.filter((k) => before[k] !== next[k]);
    if (changed.length === 0) throw new BadRequestException('Tidak ada nilai yang berbeda dari bawaan saat ini');
    await this.prisma.$transaction(async (tx) => {
      await tx.appSetting.upsert({
        where: { key: KOMUNITAS_DEFAULTS_SETTING_KEY },
        create: { key: KOMUNITAS_DEFAULTS_SETTING_KEY, value: next as unknown as Prisma.InputJsonValue, updatedById: actor.id },
        update: { value: next as unknown as Prisma.InputJsonValue, updatedById: actor.id }
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'PLATFORM_DEFAULTS_UPDATED',
          entityType: 'AppSetting',
          entityId: KOMUNITAS_DEFAULTS_SETTING_KEY,
          diff: withAdminMark(actor, {
            reason,
            changes: Object.fromEntries(changed.map((k) => [k, { from: before[k], to: next[k] }]))
          }) as unknown as Prisma.InputJsonValue
        }
      });
    });
    return this.getPlatformDefaults(actor);
  }
}
