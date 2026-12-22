import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { komunitasInRegion, regionScopeForActor } from '../common/admin-wilayah';
import { parseTanggalQuery } from '../common/query-validasi';
import type { Prisma } from '@green-community/database';
import { PrismaService } from '../prisma/prisma.service';
import {
  countedAnggotaMembership,
  countedKomunitas,
  WIB_OFFSET_MS,
  countedDepositWhere,
  countedLinelessDepositWhere,
  countedWeightLineWhere,
  depositDate,
  type DateRange,
  effectiveWeightKg,
  round2,
  startOfMonthWib
} from '../common/report-metrics';
import { ilikeEquals } from '../common/teks-like';

type Granularity = 'day' | 'week' | 'month';

function toNumber(value: unknown): number {
  return value === null || value === undefined ? 0 : Number(value);
}

function periodKey(date: Date, granularity: Granularity): string {
  // Keputusan tim No. 55: pengelompokan harian/mingguan/bulanan laporan memakai WIB (UTC+7).
  const wib = new Date(date.getTime() + WIB_OFFSET_MS);
  if (granularity === 'day') {
    return wib.toISOString().slice(0, 10);
  }
  if (granularity === 'week') {
    const firstDayOfYear = new Date(Date.UTC(wib.getUTCFullYear(), 0, 1));
    const days = Math.floor((wib.getTime() - firstDayOfYear.getTime()) / 86400000);
    const week = Math.ceil((days + firstDayOfYear.getUTCDay() + 1) / 7);
    return `${wib.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
  }
  return `${wib.getUTCFullYear()}-${String(wib.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** Rentang opsional dari query (tanpa parameter = sepanjang waktu, perilaku lama). */
function toRange(dateFrom?: string, dateTo?: string): DateRange {
  return {
    from: dateFrom ? parseTanggalQuery(dateFrom, 'dateFrom') : undefined,
    to: dateTo ? parseTanggalQuery(dateTo, 'dateTo') : undefined
  };
}

const DAY_MS = 86_400_000;

/** Admin A1 (C4): opsi tambahan ringkasan/tren/jenis: satu komunitas dan perbandingan dengan periode sebelumnya. */
export interface ReportOpts {
  komunitasId?: string;
  compare?: string;
}

export function parseCompare(raw: string | undefined): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  if (!v) return false;
  if (v !== 'prev') throw new BadRequestException('compare hanya boleh "prev"');
  return true;
}

/** Selisih mutlak dan persen terhadap periode lalu; persen null bila periode lalu 0 dan sekarang tidak 0. */
export function deltaOf(current: number, previous: number): { abs: number; percent: number | null } {
  const abs = round2(current - previous);
  if (previous === 0) return { abs, percent: current === 0 ? 0 : null };
  return { abs, percent: Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10 };
}

/**
 * Rentang laporan Admin A1: tanggal saja (YYYY-MM-DD) dibaca sebagai hari UTC penuh (akhir inklusif); bawaan 30 hari terakhir.
 * `previous` = rentang berpanjang sama yang tepat mendahului.
 */
export function parseReportRange(
  dateFrom?: string,
  dateTo?: string,
  now = new Date()
): { from: Date; to: Date; previous: { from: Date; to: Date } } {
  const to = dateTo ? parseTanggalQuery(dateTo, 'dateTo', true) : now;
  const from = dateFrom ? parseTanggalQuery(dateFrom, 'dateFrom') : new Date(to.getTime() - 30 * DAY_MS);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new BadRequestException('Tanggal tidak valid');
  if (from > to) throw new BadRequestException('dateFrom tidak boleh melewati dateTo');
  const len = to.getTime() - from.getTime();
  const pTo = new Date(from.getTime() - 1);
  return { from, to, previous: { from: new Date(pTo.getTime() - len), to: pTo } };
}

type SummaryDelta = Record<
  'totalWeightKg' | 'totalTransactions' | 'totalPointsAwarded' | 'totalCashPaid' | 'totalCashPending',
  { abs: number; percent: number | null }
>;
export interface ReportSummaryValues {
  totalWeightKg: number;
  totalTransactions: number;
  totalPointsAwarded: number;
  totalCashPaid: number;
  totalCashPending: number;
  totalActiveKomunitas: number;
  totalAnggota: number;
}
export interface ReportSummary extends ReportSummaryValues {
  dateFrom: string;
  dateTo: string;
  /** Hanya bila compare=prev. */
  previous?: ReportSummaryValues & { dateFrom: string; dateTo: string };
  delta?: SummaryDelta;
}

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Satu komunitas di luar wilayah Admin Wilayah: 403 (bukan angka nol). */
  private async assertKomunitasScope(region: string | null, komunitasId?: string): Promise<void> {
    if (!komunitasId || !region) return;
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { kecamatan: true } });
    if (!k || k.kecamatan.trim().toLowerCase() !== region.toLowerCase())
      throw new ForbiddenException('Komunitas ini berada di luar wilayah tugas Anda.');
  }

  /**
   * Butir 8: semua agregat menerima `actorId` opsional (parameter terakhir). Admin Wilayah (regionScope) hanya menghitung komunitas
   * sekecamatan; Super Admin atau tanpa pelaku menghitung semuanya; REGIONAL_ADMIN tanpa regionScope ditolak 403 (butir 2).
   * Admin A1: `opts.komunitasId` membatasi ke satu komunitas; `opts.compare = 'prev'` menambah `previous` dan `delta` (periode sama panjang sebelumnya).
   */
  async getSummary(dateFrom?: string, dateTo?: string, actorId?: string, opts: ReportOpts = {}): Promise<ReportSummary> {
    const region = await regionScopeForActor(this.prisma, actorId);
    await this.assertKomunitasScope(region, opts.komunitasId);
    const compare = parseCompare(opts.compare);
    const from = dateFrom ? parseTanggalQuery(dateFrom, 'dateFrom') : new Date(Date.now() - 30 * 86400000);
    const to = dateTo ? parseTanggalQuery(dateTo, 'dateTo') : new Date();
    const current = await this.summaryFor({ from, to }, region, opts.komunitasId);
    const base = { dateFrom: from.toISOString(), dateTo: to.toISOString(), ...current };
    if (!compare) return base;
    const pTo = new Date(from.getTime() - 1);
    const pFrom = new Date(pTo.getTime() - (to.getTime() - from.getTime()));
    const prev = await this.summaryFor({ from: pFrom, to: pTo }, region, opts.komunitasId);
    const keys = ['totalWeightKg', 'totalTransactions', 'totalPointsAwarded', 'totalCashPaid', 'totalCashPending'] as const;
    return {
      ...base,
      previous: { dateFrom: pFrom.toISOString(), dateTo: pTo.toISOString(), ...prev },
      delta: Object.fromEntries(keys.map((k) => [k, deltaOf(current[k], prev[k])])) as SummaryDelta
    };
  }

  private async summaryFor(range: { from: Date; to: Date }, region: string | null, komunitasId?: string) {
    const counted = countedKomunitas(region, komunitasId);
    const { from, to } = range;

    // C11/UD24: definisi yang sama dengan Dashboard (src/common/report-metrics.ts): setoran menunggu + terverifikasi dari komunitas
    // yang dihitung, menurut tanggal timbang; berat dari baris KG OUTPUT; anggota = orang unik berkeanggotaan Anggota aktif.
    const [weightAgg, linelessWeightAgg, transactionCount, pointsAgg, activeKomunitas, anggotaUsers, cashPaidAgg, unpaid] =
      await Promise.all([
        this.prisma.wasteTransactionLine.aggregate({ where: countedWeightLineWhere(range, region, komunitasId), _sum: { qty: true } }),
        this.prisma.wasteTransaction.aggregate({
          where: countedLinelessDepositWhere(range, region, komunitasId),
          _sum: { totalWeightKg: true }
        }),
        this.prisma.wasteTransaction.count({ where: countedDepositWhere(range, region, komunitasId) }),
        this.prisma.pointsLedgerEntry.aggregate({
          where: { createdAt: { gte: from, lte: to }, type: 'EARN', membership: { komunitas: counted } },
          _sum: { points: true }
        }),
        this.prisma.komunitas.count({ where: counted }),
        this.prisma.komunitasMembership.findMany({
          where: countedAnggotaMembership(region, komunitasId),
          select: { userId: true },
          distinct: ['userId']
        }),
        // Rupiah handed over: the amount frozen when a verifier marked it paid.
        this.prisma.wasteTransaction.aggregate({
          where: { ...countedDepositWhere(range, region, komunitasId), status: 'VERIFIED', cashPaidAt: { not: null } },
          _sum: { cashPaidAmount: true }
        }),
        // Verified but not yet paid: owed at the deposit's value at catalog prices.
        this.prisma.wasteTransaction.findMany({
          where: { ...countedDepositWhere(range, region, komunitasId), status: 'VERIFIED', cashPaidAt: null },
          select: { totalValue: true, pointsLedger: { where: { type: 'EARN' }, select: { points: true } } }
        })
      ]);
    const totalAnggota = anggotaUsers.length;

    let totalCashPending = 0;
    for (const t of unpaid) {
      const points = t.pointsLedger.reduce((sum, e) => sum + e.points, 0);
      if (points > 0) totalCashPending += Number(t.totalValue);
    }
    totalCashPending = round2(totalCashPending);

    return {
      totalWeightKg: round2(toNumber(weightAgg._sum.qty) + toNumber(linelessWeightAgg._sum.totalWeightKg)),
      totalTransactions: transactionCount,
      totalPointsAwarded: pointsAgg._sum.points ?? 0,
      totalCashPaid: toNumber(cashPaidAgg._sum.cashPaidAmount),
      totalCashPending,
      totalActiveKomunitas: activeKomunitas,
      totalAnggota
    };
  }

  /** Tren per periode (larik). Admin A1: `opts.komunitasId` membatasi satu komunitas. Perbandingan: lihat `getTrendCompare`. */
  async getTrend(granularity: Granularity = 'month', months = 6, actorId?: string, opts: { komunitasId?: string } = {}) {
    const region = await regionScopeForActor(this.prisma, actorId);
    await this.assertKomunitasScope(region, opts.komunitasId);
    return this.trendBuckets(granularity, { from: startOfMonthWib(new Date(), -months) }, region, opts.komunitasId);
  }

  /** Bentuk `compare=prev`: `{ current, previous }`; previous = jendela bulan sama panjang tepat sebelum jendela sekarang. */
  async getTrendCompare(granularity: Granularity = 'month', months = 6, actorId?: string, opts: { komunitasId?: string } = {}) {
    const region = await regionScopeForActor(this.prisma, actorId);
    await this.assertKomunitasScope(region, opts.komunitasId);
    const now = new Date();
    const from = startOfMonthWib(now, -months);
    const pFrom = startOfMonthWib(now, -2 * months);
    const pTo = new Date(from.getTime() - 1);
    const [current, previous] = await Promise.all([
      this.trendBuckets(granularity, { from }, region, opts.komunitasId),
      this.trendBuckets(granularity, { from: pFrom, to: pTo }, region, opts.komunitasId)
    ]);
    return { current, previous };
  }

  /** Tren harian (hari WIB) untuk rentang bebas; dipakai grafik laporan lengkap. */
  async getTrendHarian(from: Date, to: Date, actorId?: string, komunitasId?: string) {
    const region = await regionScopeForActor(this.prisma, actorId);
    await this.assertKomunitasScope(region, komunitasId);
    return this.trendBuckets('day', { from, to }, region, komunitasId);
  }

  private async trendBuckets(granularity: Granularity, range: { from: Date; to?: Date }, region: string | null, komunitasId?: string) {
    const counted = countedKomunitas(region, komunitasId);
    const { from, to } = range;
    const joinedAt = { gte: from, ...(to ? { lte: to } : {}) };

    const [lines, lineless, memberships] = await Promise.all([
      this.prisma.wasteTransactionLine.findMany({
        where: countedWeightLineWhere({ from, to }, region, komunitasId),
        select: { qty: true, transaction: { select: { weighedAt: true, createdAt: true } } }
      }),
      this.prisma.wasteTransaction.findMany({
        where: countedLinelessDepositWhere({ from, to }, region, komunitasId),
        select: { totalWeightKg: true, weighedAt: true, createdAt: true }
      }),
      this.prisma.komunitasMembership.findMany({
        where: {
          role: 'ANGGOTA',
          joinedAt,
          ...(region || komunitasId
            ? {
                komunitas: {
                  ...(region ? { kecamatan: ilikeEquals(region) } : {}),
                  ...(komunitasId ? { id: komunitasId } : {})
                }
              }
            : {})
        },
        select: { joinedAt: true }
      })
    ]);

    const points = await this.prisma.pointsLedgerEntry.findMany({
      where: { createdAt: joinedAt, type: 'EARN', membership: { komunitas: counted } },
      select: { createdAt: true, points: true }
    });

    const buckets = new Map<string, { totalWeightKg: number; memberCount: number; pointsAwarded: number }>();

    for (const line of lines) {
      const key = periodKey(depositDate(line.transaction), granularity);
      const bucket = buckets.get(key) ?? { totalWeightKg: 0, memberCount: 0, pointsAwarded: 0 };
      bucket.totalWeightKg += toNumber(line.qty);
      buckets.set(key, bucket);
    }
    for (const tx of lineless) {
      const key = periodKey(depositDate(tx), granularity);
      const bucket = buckets.get(key) ?? { totalWeightKg: 0, memberCount: 0, pointsAwarded: 0 };
      bucket.totalWeightKg += toNumber(tx.totalWeightKg);
      buckets.set(key, bucket);
    }
    for (const m of memberships) {
      const key = periodKey(m.joinedAt, granularity);
      const bucket = buckets.get(key) ?? { totalWeightKg: 0, memberCount: 0, pointsAwarded: 0 };
      bucket.memberCount += 1;
      buckets.set(key, bucket);
    }
    for (const p of points) {
      const key = periodKey(p.createdAt, granularity);
      const bucket = buckets.get(key) ?? { totalWeightKg: 0, memberCount: 0, pointsAwarded: 0 };
      bucket.pointsAwarded += p.points;
      buckets.set(key, bucket);
    }

    return Array.from(buckets.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([period, values]) => ({ period, ...values, totalWeightKg: round2(values.totalWeightKg) }));
  }

  /** UD24: ikut filter periode (dateFrom/dateTo, tanggal timbang) dan menyertakan pangsa terhadap total (bukan terhadap baris teratas). */
  async getByRegion(dateFrom?: string, dateTo?: string, actorId?: string) {
    const region = await regionScopeForActor(this.prisma, actorId);
    // Region comes from the komunitas the deposit was recorded at (its kecamatan).
    const transactions = await this.prisma.wasteTransaction.findMany({
      where: countedDepositWhere(toRange(dateFrom, dateTo), region),
      select: {
        totalWeightKg: true,
        totalValue: true,
        komunitas: { select: { kecamatan: true } },
        lines: { select: { qty: true, uom: true, direction: true } }
      }
    });

    const byRegion = new Map<string, { totalWeightKg: number; totalValue: number }>();
    for (const tx of transactions) {
      const bucket = byRegion.get(tx.komunitas.kecamatan) ?? { totalWeightKg: 0, totalValue: 0 };
      bucket.totalWeightKg += effectiveWeightKg(tx);
      bucket.totalValue += toNumber(tx.totalValue);
      byRegion.set(tx.komunitas.kecamatan, bucket);
    }
    const total = Array.from(byRegion.values()).reduce((sum, r) => sum + r.totalWeightKg, 0);

    return Array.from(byRegion.entries())
      .map(([kecamatan, values]) => ({
        kecamatan,
        totalWeightKg: round2(values.totalWeightKg),
        totalValue: values.totalValue,
        percentage: total > 0 ? Math.round((values.totalWeightKg / total) * 1000) / 10 : 0
      }))
      .sort((a, b) => b.totalWeightKg - a.totalWeightKg);
  }

  /**
   * Berat per jenis sampah. Admin A1: `opts.komunitasId` membatasi satu komunitas; `opts.compare = 'prev'` menambah di tiap baris
   * `previousWeightKg`, `deltaKg`, `deltaPercent` (jenis yang hanya ada di periode lalu ikut tampil dengan berat 0).
   */
  async getByWasteType(dateFrom?: string, dateTo?: string, actorId?: string, opts: ReportOpts = {}) {
    const region = await regionScopeForActor(this.prisma, actorId);
    await this.assertKomunitasScope(region, opts.komunitasId);
    const compare = parseCompare(opts.compare);
    const range = toRange(dateFrom, dateTo);
    const rows = await this.wasteTypeRows(range, region, opts.komunitasId);
    if (!compare) return rows;
    // Tanpa rentang: tidak ada periode lalu yang bermakna; bandingkan dengan 30 hari terakhir seperti ringkasan.
    const to = range.to ?? new Date();
    const from = range.from ?? new Date(to.getTime() - 30 * DAY_MS);
    const pTo = new Date(from.getTime() - 1);
    const pFrom = new Date(pTo.getTime() - (to.getTime() - from.getTime()));
    const cur = range.from || range.to ? rows : await this.wasteTypeRows({ from, to }, region, opts.komunitasId);
    const prev = await this.wasteTypeRows({ from: pFrom, to: pTo }, region, opts.komunitasId);
    const prevBy = new Map(prev.map((r) => [r.wasteType, r.totalWeightKg]));
    const types = new Set([...cur.map((r) => r.wasteType), ...prev.map((r) => r.wasteType)]);
    const curBy = new Map(cur.map((r) => [r.wasteType, r]));
    return [...types]
      .map((wasteType) => {
        const r = curBy.get(wasteType);
        const weight = r?.totalWeightKg ?? 0;
        const before = prevBy.get(wasteType) ?? 0;
        const d = deltaOf(weight, before);
        return {
          wasteType,
          totalWeightKg: weight,
          percentage: r?.percentage ?? 0,
          previousWeightKg: before,
          deltaKg: d.abs,
          deltaPercent: d.percent
        };
      })
      .sort((a, b) => b.totalWeightKg - a.totalWeightKg);
  }

  private async wasteTypeRows(range: DateRange, region: string | null, komunitasId?: string) {
    // Grouped by line-level wasteType (not the transaction's primary type) so a mixed
    // self-report (e.g. Plastik + Organik in one transaction) counts toward both, not just
    // whichever type contributed the most value. UD24/C16: KG OUTPUT lines of counted deposits within the period.
    const [grouped, groupedLineless] = await Promise.all([
      this.prisma.wasteTransactionLine.groupBy({
        by: ['wasteType'],
        where: countedWeightLineWhere(range, region, komunitasId),
        _sum: { qty: true }
      }),
      this.prisma.wasteTransaction.groupBy({
        by: ['wasteType'],
        where: countedLinelessDepositWhere(range, region, komunitasId),
        _sum: { totalWeightKg: true }
      })
    ]);

    const byType = new Map<string, number>();
    for (const g of grouped) byType.set(g.wasteType, (byType.get(g.wasteType) ?? 0) + toNumber(g._sum.qty));
    for (const g of groupedLineless) byType.set(g.wasteType, (byType.get(g.wasteType) ?? 0) + toNumber(g._sum.totalWeightKg));
    const total = Array.from(byType.values()).reduce((sum, w) => sum + w, 0);

    return Array.from(byType.entries())
      .map(([wasteType, weight]) => ({
        wasteType,
        totalWeightKg: round2(weight),
        percentage: total > 0 ? Math.round((weight / total) * 1000) / 10 : 0
      }))
      .sort((a, b) => b.totalWeightKg - a.totalWeightKg);
  }

  // ===================== Admin A1 (C4, C5) =====================

  /** Metrik per komunitas untuk satu rentang (dipakai bersama periode sekarang dan sebelumnya). */
  private async komunitasMetrics(range: DateRange, region: string | null, komunitasId?: string) {
    const counted = countedKomunitas(region, komunitasId);
    const [lines, lineless, deposits, points, unpaid] = await Promise.all([
      this.prisma.wasteTransactionLine.findMany({
        where: countedWeightLineWhere(range, region, komunitasId),
        select: { qty: true, transaction: { select: { komunitasId: true } } }
      }),
      this.prisma.wasteTransaction.findMany({
        where: countedLinelessDepositWhere(range, region, komunitasId),
        select: { komunitasId: true, totalWeightKg: true }
      }),
      this.prisma.wasteTransaction.findMany({
        where: countedDepositWhere(range, region, komunitasId),
        select: { komunitasId: true, anggotaMembershipId: true }
      }),
      this.prisma.pointsLedgerEntry.findMany({
        where: {
          type: 'EARN',
          createdAt: { ...(range.from ? { gte: range.from } : {}), ...(range.to ? { lte: range.to } : {}) },
          membership: { komunitas: counted }
        },
        select: { points: true, membership: { select: { komunitasId: true } } }
      }),
      this.prisma.wasteTransaction.findMany({
        where: { ...countedDepositWhere(range, region, komunitasId), status: 'VERIFIED', cashPaidAt: null },
        select: { komunitasId: true, totalValue: true, pointsLedger: { where: { type: 'EARN' }, select: { points: true } } }
      })
    ]);
    type M = { beratKg: number; setoran: number; anggotaBersetor: Set<string>; poin: number; rpBelumDiselesaikan: number };
    const out = new Map<string, M>();
    const get = (id: string): M => {
      let m = out.get(id);
      if (!m) {
        m = { beratKg: 0, setoran: 0, anggotaBersetor: new Set(), poin: 0, rpBelumDiselesaikan: 0 };
        out.set(id, m);
      }
      return m;
    };
    for (const l of lines) get(l.transaction.komunitasId).beratKg += toNumber(l.qty);
    for (const t of lineless) get(t.komunitasId).beratKg += toNumber(t.totalWeightKg);
    for (const d of deposits) {
      const m = get(d.komunitasId);
      m.setoran++;
      if (d.anggotaMembershipId) m.anggotaBersetor.add(d.anggotaMembershipId);
    }
    for (const p of points) get(p.membership.komunitasId).poin += p.points;
    for (const t of unpaid) {
      if (t.pointsLedger.reduce((sum, e) => sum + e.points, 0) > 0) get(t.komunitasId).rpBelumDiselesaikan += Number(t.totalValue);
    }
    return out;
  }

  /**
   * Laporan per komunitas (komunitas yang dihitung, tanpa setoran tetap tampil dengan 0). `anggota` = anggota aktif komunitas;
   * `anggotaBersetor` = anggota unik yang bersetor pada periode; `rpBelumDiselesaikan` = nilai setoran VERIFIED yang uangnya belum
   * ditandai dibayar (sama dengan `totalCashPending` ringkasan). `delta` selalu dibandingkan dengan periode sama panjang sebelumnya.
   */
  async getByKomunitas(dateFrom?: string, dateTo?: string, actorId?: string, opts: { komunitasId?: string } = {}) {
    const region = await regionScopeForActor(this.prisma, actorId);
    await this.assertKomunitasScope(region, opts.komunitasId);
    const r = parseReportRange(dateFrom, dateTo);
    const [komunitas, members, cur, prev] = await Promise.all([
      this.prisma.komunitas.findMany({
        where: countedKomunitas(region, opts.komunitasId),
        select: { id: true, name: true, kecamatan: true },
        orderBy: { name: 'asc' }
      }),
      this.prisma.komunitasMembership.groupBy({
        by: ['komunitasId'],
        where: countedAnggotaMembership(region, opts.komunitasId),
        _count: { _all: true }
      }),
      this.komunitasMetrics({ from: r.from, to: r.to }, region, opts.komunitasId),
      this.komunitasMetrics(r.previous, region, opts.komunitasId)
    ]);
    const anggota = new Map(members.map((m) => [m.komunitasId, m._count._all]));
    const items = komunitas
      .map((k) => {
        const c = cur.get(k.id);
        const p = prev.get(k.id);
        const row = {
          komunitasId: k.id,
          name: k.name,
          kecamatan: k.kecamatan,
          beratKg: round2(c?.beratKg ?? 0),
          setoran: c?.setoran ?? 0,
          anggota: anggota.get(k.id) ?? 0,
          anggotaBersetor: c?.anggotaBersetor.size ?? 0,
          poin: c?.poin ?? 0,
          rpBelumDiselesaikan: round2(c?.rpBelumDiselesaikan ?? 0)
        };
        const before = {
          beratKg: round2(p?.beratKg ?? 0),
          setoran: p?.setoran ?? 0,
          anggotaBersetor: p?.anggotaBersetor.size ?? 0,
          poin: p?.poin ?? 0,
          rpBelumDiselesaikan: round2(p?.rpBelumDiselesaikan ?? 0)
        };
        return {
          ...row,
          previous: before,
          delta: {
            beratKg: deltaOf(row.beratKg, before.beratKg),
            setoran: deltaOf(row.setoran, before.setoran),
            anggotaBersetor: deltaOf(row.anggotaBersetor, before.anggotaBersetor),
            poin: deltaOf(row.poin, before.poin),
            rpBelumDiselesaikan: deltaOf(row.rpBelumDiselesaikan, before.rpBelumDiselesaikan)
          }
        };
      })
      .sort((a, b) => b.beratKg - a.beratKg || a.name.localeCompare(b.name, 'id'));
    return {
      dateFrom: r.from.toISOString(),
      dateTo: r.to.toISOString(),
      previous: { dateFrom: r.previous.from.toISOString(), dateTo: r.previous.to.toISOString() },
      items
    };
  }

  private lintasKomunitasWhere(
    region: string | null,
    komunitasId?: string
  ): { komunitasId?: string; komunitas: Prisma.KomunitasWhereInput } {
    return {
      ...(komunitasId ? { komunitasId } : {}),
      komunitas: { deletedAt: null, ...(region ? komunitasInRegion(region) : {}) }
    };
  }

  /**
   * Penjualan lintas komunitas (hanya ACTIVE; dibatalkan tidak dihitung) menurut tanggal penjualan. Per jenis (sku), per komunitas,
   * per periode (`granularity` day|week|month, bawaan month), dan per kanal. Rentang bawaan 30 hari; tanggal saja = hari penuh.
   */
  async getSales(dateFrom?: string, dateTo?: string, actorId?: string, opts: { komunitasId?: string; granularity?: Granularity } = {}) {
    const region = await regionScopeForActor(this.prisma, actorId);
    await this.assertKomunitasScope(region, opts.komunitasId);
    const r = parseReportRange(dateFrom, dateTo);
    const granularity = opts.granularity ?? 'month';
    const sales = await this.prisma.sale.findMany({
      where: { status: 'ACTIVE', soldAt: { gte: r.from, lte: r.to }, ...this.lintasKomunitasWhere(region, opts.komunitasId) },
      select: {
        soldAt: true,
        channel: true,
        totalValue: true,
        komunitas: { select: { id: true, name: true } },
        lines: { select: { sku: true, name: true, quantityKg: true, value: true } }
      }
    });
    const jenis = new Map<string, { sku: string; name: string; kg: number; nilai: number }>();
    const komun = new Map<string, { komunitasId: string; name: string; penjualan: number; kg: number; nilai: number }>();
    const periode = new Map<string, { period: string; penjualan: number; kg: number; nilai: number }>();
    const kanal = new Map<string, { channel: string; penjualan: number; kg: number; nilai: number }>();
    let totalKg = 0;
    let totalNilai = 0;
    for (const s of sales) {
      const kg = s.lines.reduce((sum, l) => sum + toNumber(l.quantityKg), 0);
      const nilai = toNumber(s.totalValue);
      totalKg += kg;
      totalNilai += nilai;
      const bump = <T extends { penjualan: number; kg: number; nilai: number }>(m: Map<string, T>, key: string, init: T) => {
        const e = m.get(key) ?? init;
        e.penjualan += 1;
        e.kg += kg;
        e.nilai += nilai;
        m.set(key, e);
      };
      bump(komun, s.komunitas.id, { komunitasId: s.komunitas.id, name: s.komunitas.name, penjualan: 0, kg: 0, nilai: 0 });
      const pk = periodKey(s.soldAt, granularity);
      bump(periode, pk, { period: pk, penjualan: 0, kg: 0, nilai: 0 });
      bump(kanal, s.channel, { channel: s.channel, penjualan: 0, kg: 0, nilai: 0 });
      for (const l of s.lines) {
        const e = jenis.get(l.sku) ?? { sku: l.sku, name: l.name, kg: 0, nilai: 0 };
        e.kg += toNumber(l.quantityKg);
        e.nilai += toNumber(l.value);
        jenis.set(l.sku, e);
      }
    }
    const fin = <T extends { kg: number; nilai: number }>(x: T): T => ({ ...x, kg: round2(x.kg), nilai: round2(x.nilai) });
    return {
      dateFrom: r.from.toISOString(),
      dateTo: r.to.toISOString(),
      granularity,
      total: { penjualan: sales.length, kg: round2(totalKg), nilai: round2(totalNilai) },
      perJenis: [...jenis.values()].map(fin).sort((a, b) => b.kg - a.kg || a.name.localeCompare(b.name, 'id')),
      perKomunitas: [...komun.values()].map(fin).sort((a, b) => b.nilai - a.nilai || a.name.localeCompare(b.name, 'id')),
      perPeriode: [...periode.values()].map(fin).sort((a, b) => a.period.localeCompare(b.period)),
      perKanal: [...kanal.values()].map(fin).sort((a, b) => b.nilai - a.nilai)
    };
  }

  /** Hasil olahan lintas komunitas (catatan tidak dihapus) menurut tanggal produksi: per jenis olahan (nama), per komunitas, per periode. */
  async getProcessing(
    dateFrom?: string,
    dateTo?: string,
    actorId?: string,
    opts: { komunitasId?: string; granularity?: Granularity } = {}
  ) {
    const region = await regionScopeForActor(this.prisma, actorId);
    await this.assertKomunitasScope(region, opts.komunitasId);
    const r = parseReportRange(dateFrom, dateTo);
    const granularity = opts.granularity ?? 'month';
    const rows = await this.prisma.processingRecord.findMany({
      where: { deletedAt: null, recordedOn: { gte: r.from, lte: r.to }, ...this.lintasKomunitasWhere(region, opts.komunitasId) },
      select: { recordedOn: true, quantityKg: true, type: { select: { name: true } }, komunitas: { select: { id: true, name: true } } }
    });
    const jenis = new Map<string, { name: string; kg: number; catatan: number }>();
    const komun = new Map<string, { komunitasId: string; name: string; kg: number; catatan: number }>();
    const periode = new Map<string, { period: string; kg: number; catatan: number }>();
    let total = 0;
    for (const x of rows) {
      const kg = toNumber(x.quantityKg);
      total += kg;
      const j = jenis.get(x.type.name) ?? { name: x.type.name, kg: 0, catatan: 0 };
      j.kg += kg;
      j.catatan += 1;
      jenis.set(x.type.name, j);
      const k = komun.get(x.komunitas.id) ?? { komunitasId: x.komunitas.id, name: x.komunitas.name, kg: 0, catatan: 0 };
      k.kg += kg;
      k.catatan += 1;
      komun.set(x.komunitas.id, k);
      const pk = periodKey(x.recordedOn, granularity);
      const p = periode.get(pk) ?? { period: pk, kg: 0, catatan: 0 };
      p.kg += kg;
      p.catatan += 1;
      periode.set(pk, p);
    }
    const fin = <T extends { kg: number }>(x: T): T => ({ ...x, kg: round2(x.kg) });
    return {
      dateFrom: r.from.toISOString(),
      dateTo: r.to.toISOString(),
      granularity,
      total: { catatan: rows.length, kg: round2(total) },
      perJenis: [...jenis.values()].map(fin).sort((a, b) => b.kg - a.kg || a.name.localeCompare(b.name, 'id')),
      perKomunitas: [...komun.values()].map(fin).sort((a, b) => b.kg - a.kg || a.name.localeCompare(b.name, 'id')),
      perPeriode: [...periode.values()].map(fin).sort((a, b) => a.period.localeCompare(b.period))
    };
  }
}
