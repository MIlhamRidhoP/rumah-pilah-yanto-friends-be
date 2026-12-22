import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { assertKomunitasUangTerbuka } from '../common/komunitas-ditangguhkan';
import { notifyPengurusAdminChange, withAdminMark } from '../common/admin-ubah-data';
import { PrismaService } from '../prisma/prisma.service';
import type { CreateSaleDto, QuerySalesDto, SaleChannelValue } from './dto/sales.dto';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 3_600_000;

export function wibDateKey(date: Date): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
}

function parseDateStr(raw: string, label: string): string {
  const m = DATE_RE.exec((raw ?? '').trim());
  if (!m) throw new BadRequestException(`${label} harus berformat YYYY-MM-DD`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const check = new Date(Date.UTC(y, mo - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== mo || check.getUTCDate() !== d) {
    throw new BadRequestException(`${label} bukan tanggal kalender yang sah`);
  }
  return `${m[1]}-${m[2]}-${m[3]}`;
}

function dateOnlyUtc(dateStr: string): Date {
  return new Date(`${dateStr}T00:00:00.000Z`);
}

function oneYearBefore(dateStr: string): string {
  const d = dateOnlyUtc(dateStr);
  d.setUTCFullYear(d.getUTCFullYear() - 1);
  return d.toISOString().slice(0, 10);
}

/** Bilangan dalam satuan sen (x100), dibulatkan, supaya hitungan kg dan rupiah tidak terkena galat pecahan. */
const cents = (n: number): number => Math.round(n * 100);
const fromCents = (c: number): number => c / 100;
const fmtKg = (c: number): string => `${(c / 100).toFixed(2).replace('.', ',')} kg`;

type Db = PrismaService | Prisma.TransactionClient;

const SALE_INCLUDE = { lines: { orderBy: { name: 'asc' } } } satisfies Prisma.SaleInclude;
type SaleRow = Prisma.SaleGetPayload<{ include: typeof SALE_INCLUDE }>;

/**
 * Penjualan (keputusan pemilik 12 Des, section 21). Stok per jenis dihitung, tidak disimpan: kg setoran VERIFIED (baris OUTPUT KG,
 * setoran tidak terhapus) dikurangi kg penjualan ACTIVE. Uang penjualan = pemasukan kas komunitas; TIDAK menyentuh saldo anggota,
 * ledger tabungan, maupun poin.
 */
@Injectable()
export class SalesService {
  constructor(private readonly prisma: PrismaService) {}

  private async assertKomunitas(komunitasId: string) {
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { id: true, deletedAt: true } });
    if (!k || k.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');
  }

  /** Stok per jenis (dalam sen kg): setoran VERIFIED dikurangi penjualan ACTIVE. Dipakai di dalam transaksi berkunci maupun untuk bacaan. */
  private async stockCents(db: Db, komunitasId: string): Promise<Map<string, number>> {
    const [deposited, sold] = await Promise.all([
      db.wasteTransactionLine.groupBy({
        by: ['catalogItemId'],
        where: {
          direction: 'OUTPUT',
          uom: 'KG',
          catalogItemId: { not: null },
          transaction: { komunitasId, status: 'VERIFIED', deletedAt: null }
        },
        _sum: { qty: true }
      }),
      db.saleLine.groupBy({
        by: ['wasteCatalogItemId'],
        where: { sale: { komunitasId, status: 'ACTIVE' } },
        _sum: { quantityKg: true }
      })
    ]);
    const stock = new Map<string, number>();
    for (const d of deposited) if (d.catalogItemId) stock.set(d.catalogItemId, cents(Number(d._sum.qty ?? 0)));
    for (const s of sold) stock.set(s.wasteCatalogItemId, (stock.get(s.wasteCatalogItemId) ?? 0) - cents(Number(s._sum.quantityKg ?? 0)));
    return stock;
  }

  /** GET stock: jenis dengan stok lebih dari 0, urut nama. */
  async stock(komunitasId: string) {
    await this.assertKomunitas(komunitasId);
    const stock = await this.stockCents(this.prisma, komunitasId);
    const ids = [...stock.entries()].filter(([, c]) => c > 0).map(([id]) => id);
    const items = ids.length
      ? await this.prisma.wasteCatalogItem.findMany({
          where: { id: { in: ids } },
          select: { id: true, sku: true, name: true, currentPrice: true }
        })
      : [];
    const rows = items
      .map((i) => ({
        itemId: i.id,
        sku: i.sku,
        name: i.name,
        stokKg: fromCents(stock.get(i.id) ?? 0),
        hargaKatalogPerKg: i.currentPrice === null ? null : Number(i.currentPrice)
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'id'));
    return { items: rows, totalKg: fromCents(rows.reduce((sum, r) => sum + cents(r.stokKg), 0)) };
  }

  private async peopleOf(komunitasId: string, userIds: string[]) {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) return new Map<string, { id: string; name: string; role: string | null }>();
    const [users, memberships] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } }),
      this.prisma.komunitasMembership.findMany({ where: { komunitasId, userId: { in: ids } }, select: { userId: true, role: true } })
    ]);
    const rank: Record<string, number> = { PENGURUS: 3, PETUGAS: 2, ANGGOTA: 1 };
    const role = new Map<string, string>();
    for (const m of memberships) if ((rank[m.role] ?? 0) > (rank[role.get(m.userId) ?? ''] ?? 0)) role.set(m.userId, m.role);
    return new Map(users.map((u) => [u.id, { id: u.id, name: u.name, role: role.get(u.id) ?? null }]));
  }

  private present(s: SaleRow, people: Map<string, { id: string; name: string; role: string | null }>) {
    const lines = s.lines.map((l) => ({
      id: l.id,
      itemId: l.wasteCatalogItemId,
      sku: l.sku,
      name: l.name,
      quantityKg: Number(l.quantityKg),
      pricePerKg: Number(l.pricePerKg),
      value: Number(l.value)
    }));
    return {
      id: s.id,
      komunitasId: s.komunitasId,
      channel: s.channel,
      buyerName: s.buyerName,
      soldAt: s.soldAt.toISOString().slice(0, 10),
      note: s.note,
      status: s.status,
      totalKg: fromCents(lines.reduce((sum, l) => sum + cents(l.quantityKg), 0)),
      totalValue: Number(s.totalValue),
      createdAt: s.createdAt.toISOString(),
      createdBy: people.get(s.createdById) ?? { id: s.createdById, name: '', role: null },
      cancelReason: s.cancelReason,
      cancelledAt: s.cancelledAt ? s.cancelledAt.toISOString() : null,
      cancelledBy: s.cancelledById ? (people.get(s.cancelledById) ?? { id: s.cancelledById, name: '', role: null }) : null,
      lines
    };
  }

  private async presentMany(komunitasId: string, rows: SaleRow[]) {
    const people = await this.peopleOf(
      komunitasId,
      rows.flatMap((r) => [r.createdById, ...(r.cancelledById ? [r.cancelledById] : [])])
    );
    return rows.map((r) => this.present(r, people));
  }

  /**
   * Penjualan dengan kunci yang sama sudah tercatat: isi sama = kembalikan yang ada; isi berbeda = 409 berkode PENJUALAN_SUDAH_TERCATAT
   * (perubahan tidak disimpan diam-diam); sudah dibatalkan = 409 tanpa kode supaya klien membuat kunci baru.
   */
  private pastikanUlangSama(
    existing: SaleRow,
    isi: {
      channel: string;
      buyerName: string;
      soldAt: string;
      note: string | null;
      lines: { itemId: string; qty: number; price: number }[];
    }
  ): void {
    if (existing.status === 'CANCELLED')
      throw new ConflictException('Penjualan ini sudah dibatalkan. Simpan lagi untuk mencatat penjualan baru.');
    const tanda = (l: { itemId: string; qty: number; price: number }[]) =>
      l
        .map((x) => `${x.itemId}:${x.qty}:${x.price}`)
        .sort((a, b) => a.localeCompare(b))
        .join('|');
    const tersimpan = existing.lines.map((l) => ({
      itemId: l.wasteCatalogItemId,
      qty: cents(Number(l.quantityKg)),
      price: cents(Number(l.pricePerKg))
    }));
    const sama =
      existing.channel === isi.channel &&
      existing.buyerName === isi.buyerName &&
      existing.soldAt.toISOString().slice(0, 10) === isi.soldAt &&
      existing.note === isi.note &&
      tanda(tersimpan) === tanda(isi.lines);
    if (sama) return;
    throw new ConflictException({
      message: `Penjualan ini sudah tersimpan sebelumnya: ${fmtKg(tersimpan.reduce((n, l) => n + l.qty, 0))} ke ${existing.buyerName}. Perubahan isian belum disimpan.`,
      data: { code: 'PENJUALAN_SUDAH_TERCATAT', saleId: existing.id }
    });
  }

  async create(komunitasId: string, dto: CreateSaleDto, actor: AuthUser) {
    await this.assertKomunitas(komunitasId);
    const soldAt = parseDateStr(dto.soldAt, 'Tanggal penjualan');
    const today = wibDateKey(new Date());
    if (soldAt > today) throw new BadRequestException('Tanggal penjualan tidak boleh di masa depan');
    if (soldAt < oneYearBefore(today)) throw new BadRequestException('Tanggal penjualan tidak boleh lebih dari 1 tahun ke belakang');
    const buyerName = (dto.buyerName ?? '').trim();
    if (buyerName.length < 1 || buyerName.length > 120) throw new BadRequestException('Nama pembeli wajib diisi (1 sampai 120 karakter)');
    const note = dto.note?.trim() ? dto.note.trim() : null;

    const itemIds = dto.lines.map((l) => l.itemId);
    if (new Set(itemIds).size !== itemIds.length) throw new BadRequestException('Satu jenis hanya boleh satu baris. Gabungkan beratnya');
    const wanted = dto.lines.map((l) => {
      const qty = cents(l.quantityKg);
      const price = cents(l.pricePerKg);
      if (!(qty > 0)) throw new BadRequestException('Berat harus lebih dari 0');
      if (price < 0) throw new BadRequestException('Harga tidak boleh negatif');
      // Nilai rupiah baris: berat x harga, dibulatkan ke rupiah (hitungan sen supaya tepat).
      return { itemId: l.itemId, qty, price, value: Math.round((qty * price) / 10000) };
    });

    const items = await this.prisma.wasteCatalogItem.findMany({
      where: { id: { in: itemIds }, OR: [{ komunitasId: null }, { komunitasId }] },
      select: { id: true, sku: true, name: true }
    });
    const byId = new Map(items.map((i) => [i.id, i]));
    if (itemIds.some((id) => !byId.has(id)))
      throw new BadRequestException('Ada jenis sampah yang tidak ditemukan di katalog komunitas ini');

    const created = await this.prisma.$transaction(async (tx) => {
      // Satu penulis stok per komunitas: penjualan paralel diperiksa bergantian (anti balapan).
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'sales-stock:' + komunitasId})::bigint)`;
      // Diperiksa setelah kunci stok, jadi dua kiriman bersamaan pun hanya mencatat satu penjualan.
      if (dto.clientRequestId) {
        const existing = await tx.sale.findUnique({
          where: { komunitasId_clientRequestId: { komunitasId, clientRequestId: dto.clientRequestId } },
          include: SALE_INCLUDE
        });
        if (existing) {
          this.pastikanUlangSama(existing, { channel: dto.channel, buyerName, soldAt, note, lines: wanted });
          return existing;
        }
      }
      await assertKomunitasUangTerbuka(tx, komunitasId);
      const stock = await this.stockCents(tx, komunitasId);
      const over = wanted
        .filter((w) => w.qty > (stock.get(w.itemId) ?? 0))
        .map((w) => `${byId.get(w.itemId)!.name}: diminta ${fmtKg(w.qty)}, sisa stok ${fmtKg(Math.max(0, stock.get(w.itemId) ?? 0))}`);
      if (over.length > 0) throw new BadRequestException(`Berat melebihi stok. ${over.join('; ')}`);

      const totalValue = wanted.reduce((sum, w) => sum + w.value, 0);
      const sale = await tx.sale.create({
        data: {
          komunitasId,
          channel: dto.channel,
          buyerName,
          soldAt: dateOnlyUtc(soldAt),
          note,
          totalValue,
          createdById: actor.id,
          clientRequestId: dto.clientRequestId ?? null,
          lines: {
            create: wanted.map((w) => ({
              wasteCatalogItemId: w.itemId,
              sku: byId.get(w.itemId)!.sku,
              name: byId.get(w.itemId)!.name,
              quantityKg: fromCents(w.qty),
              pricePerKg: fromCents(w.price),
              value: w.value
            }))
          }
        },
        include: SALE_INCLUDE
      });
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'SALE_CREATED',
          entityType: 'Sale',
          entityId: sale.id,
          komunitasId,
          diff: {
            channel: sale.channel,
            buyerName,
            soldAt,
            totalValue,
            lines: wanted.map((w) => ({
              itemId: w.itemId,
              sku: byId.get(w.itemId)!.sku,
              quantityKg: fromCents(w.qty),
              pricePerKg: fromCents(w.price),
              value: w.value
            }))
          }
        }
      });
      return sale;
    });
    return (await this.presentMany(komunitasId, [created]))[0];
  }

  async list(komunitasId: string, query: QuerySalesDto) {
    await this.assertKomunitas(komunitasId);
    const from = query.from ? parseDateStr(query.from, 'Tanggal awal') : null;
    const to = query.to ? parseDateStr(query.to, 'Tanggal akhir') : null;
    if (from && to && from > to) throw new BadRequestException('Tanggal awal tidak boleh melewati tanggal akhir');
    const page = query.page && query.page > 0 ? query.page : 1;
    const pageSize = query.pageSize && query.pageSize > 0 ? Math.min(query.pageSize, 100) : 20;
    const where: Prisma.SaleWhereInput = {
      komunitasId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.channel ? { channel: query.channel } : {}),
      ...(from || to ? { soldAt: { ...(from ? { gte: dateOnlyUtc(from) } : {}), ...(to ? { lte: dateOnlyUtc(to) } : {}) } } : {})
    };

    // Ringkasan bulan berjalan (WIB), hanya penjualan ACTIVE, tidak terpengaruh filter daftar.
    const month = wibDateKey(new Date()).slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const monthStart = new Date(Date.UTC(y, m - 1, 1));
    const monthEnd = new Date(Date.UTC(y, m, 0));
    const monthWhere: Prisma.SaleWhereInput = { komunitasId, status: 'ACTIVE', soldAt: { gte: monthStart, lte: monthEnd } };

    const [total, rows, monthSales, monthKg] = await Promise.all([
      this.prisma.sale.count({ where }),
      this.prisma.sale.findMany({
        where,
        include: SALE_INCLUDE,
        orderBy: [{ soldAt: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize
      }),
      this.prisma.sale.aggregate({ where: monthWhere, _sum: { totalValue: true }, _count: { _all: true } }),
      this.prisma.saleLine.aggregate({ where: { sale: monthWhere }, _sum: { quantityKg: true } })
    ]);
    return {
      items: await this.presentMany(komunitasId, rows),
      total,
      page,
      pageSize,
      summary: {
        month,
        count: monthSales._count._all,
        totalKg: Number(monthKg._sum.quantityKg ?? 0),
        totalValue: Number(monthSales._sum.totalValue ?? 0)
      }
    };
  }

  async detail(komunitasId: string, saleId: string) {
    const sale = await this.prisma.sale.findFirst({ where: { id: saleId, komunitasId }, include: SALE_INCLUDE });
    if (!sale) throw new NotFoundException('Penjualan tidak ditemukan');
    return (await this.presentMany(komunitasId, [sale]))[0];
  }

  /** Nama pembeli sebelumnya (saran): unik tanpa beda huruf, terbaru dulu, maksimal 10. */
  async buyers(komunitasId: string, channel?: SaleChannelValue) {
    await this.assertKomunitas(komunitasId);
    const rows = await this.prisma.sale.findMany({
      where: { komunitasId, ...(channel ? { channel } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { buyerName: true },
      take: 300
    });
    const seen = new Set<string>();
    const names: string[] = [];
    for (const r of rows) {
      const key = r.buyerName.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      names.push(r.buyerName);
      if (names.length >= 10) break;
    }
    return names;
  }

  async cancel(komunitasId: string, saleId: string, reasonRaw: string, actor: AuthUser) {
    await this.assertKomunitas(komunitasId);
    const reason = (reasonRaw ?? '').trim();
    if (reason.length < 5) throw new BadRequestException('Alasan wajib diisi (minimal 5 karakter)');
    if (reason.length > 300) throw new BadRequestException('Alasan maksimal 300 karakter');
    const sale = await this.prisma.sale.findFirst({ where: { id: saleId, komunitasId } });
    if (!sale) throw new NotFoundException('Penjualan tidak ditemukan');
    if (sale.status === 'CANCELLED') throw new BadRequestException('Penjualan ini sudah dibatalkan');
    if (!actor.globalRole) {
      const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { pengurusCorrectionLimitDays: true } });
      const limit = k?.pengurusCorrectionLimitDays ?? 365;
      if (Date.now() - sale.createdAt.getTime() > limit * DAY_MS) {
        throw new ForbiddenException(`Penjualan ini lebih dari ${limit} hari sejak dicatat, sehingga tidak dapat lagi dibatalkan`);
      }
    }
    const cancelledAt = new Date();
    await this.prisma.$transaction(async (tx) => {
      await assertKomunitasUangTerbuka(tx, komunitasId);
      // Klaim atomik: dua pembatalan bersamaan hanya satu yang menang. Stok kembali otomatis karena stok dihitung dari penjualan ACTIVE.
      const claimed = await tx.sale.updateMany({
        where: { id: saleId, komunitasId, status: 'ACTIVE' },
        data: { status: 'CANCELLED', cancelReason: reason, cancelledById: actor.id, cancelledAt }
      });
      if (claimed.count !== 1) throw new BadRequestException('Penjualan ini sudah dibatalkan');
      await tx.auditLog.create({
        data: {
          actorId: actor.id,
          action: 'SALE_CANCELLED',
          entityType: 'Sale',
          entityId: saleId,
          komunitasId,
          diff: withAdminMark(actor, {
            reason,
            totalValue: Number(sale.totalValue),
            buyerName: sale.buyerName,
            soldAt: sale.soldAt.toISOString().slice(0, 10)
          })
        }
      });
    });
    // Admin A1 (C8): Pengurus diberi tahu bila yang membatalkan admin global (alasan sudah wajib 5..300 untuk semua).
    await notifyPengurusAdminChange(this.prisma, actor, komunitasId, `pembatalan penjualan ke ${sale.buyerName}`, reason, {
      action: 'SALE_CANCELLED',
      saleId
    });
    return this.detail(komunitasId, saleId);
  }
}
