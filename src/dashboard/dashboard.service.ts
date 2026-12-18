import { Injectable } from '@nestjs/common';
import { regionScopeForActor } from '../common/admin-wilayah';
import { PrismaService } from '../prisma/prisma.service';
import { parseReportRange } from '../reports/reports.service';
import {
  countedAnggotaMembership,
  countedKomunitas,
  countedDepositWhere,
  countedLinelessDepositWhere,
  countedWeightLineWhere,
  depositDate,
  firstJoinPerUser,
  lastNMonthKeysWib,
  monthKeyWib,
  round2,
  startOfMonthWib
} from '../common/report-metrics';

function toNumber(value: unknown): number {
  return value === null || value === undefined ? 0 : Number(value);
}

function deltaPercent(current: number, previous: number): number {
  if (previous === 0) return current === 0 ? 0 : 100;
  return Math.round(((current - previous) / previous) * 1000) / 10;
}

/** Admin A1 (C4): rentang opsional dashboard (dateFrom/dateTo; tanggal saja = hari penuh). Tanpa keduanya: perilaku lama. */
export interface DashboardRange {
  dateFrom?: string;
  dateTo?: string;
}
const hasRange = (r?: DashboardRange): r is DashboardRange => !!r && (!!r.dateFrom || !!r.dateTo);

interface KpiMetric {
  value: number;
  deltaPercent: number;
  trend: number[];
}

function cumulativeMetric(dates: Date[], monthKeys: string[]): KpiMetric {
  const sortedKeys = dates.map(monthKeyWib).sort();
  const trend = monthKeys.map((key) => sortedKeys.filter((k) => k <= key).length);
  const current = trend[trend.length - 1];
  const previous = trend[trend.length - 2] ?? 0;
  return { value: current, deltaPercent: deltaPercent(current, previous), trend };
}

function flowMetric(rows: { date: Date; amount: number }[], monthKeys: string[]): KpiMetric {
  const sums = new Map<string, number>();
  for (const row of rows) {
    const key = monthKeyWib(row.date);
    sums.set(key, (sums.get(key) ?? 0) + row.amount);
  }
  const trend = monthKeys.map((key) => Math.round((sums.get(key) ?? 0) * 100) / 100);
  const current = trend[trend.length - 1];
  const previous = trend[trend.length - 2] ?? 0;
  return { value: current, deltaPercent: deltaPercent(current, previous), trend };
}

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Butir 8: semua agregat menerima `actorId` opsional. Admin Wilayah (regionScope) hanya menghitung komunitas sekecamatan; Super Admin
   * atau tanpa pelaku menghitung semuanya; REGIONAL_ADMIN tanpa regionScope ditolak 403 (butir 2). Bentuk respons tidak berubah.
   */
  async getKpis(actorId?: string, rangeQ?: DashboardRange) {
    const region = await regionScopeForActor(this.prisma, actorId);
    const counted = countedKomunitas(region);
    const now = new Date();
    const monthKeys = lastNMonthKeysWib(6, now);
    const monthStart = startOfMonthWib(now, 0);
    const trendFrom = startOfMonthWib(now, -5);

    // C11/C16/UD02: satu definisi angka (src/common/report-metrics.ts): setoran menunggu + terverifikasi dari komunitas yang dihitung,
    // menurut tanggal timbang; berat dari baris KG OUTPUT; anggota = orang unik berkeanggotaan aktif.
    const [
      totalKomunitasPendingVerification,
      komunitasRows,
      anggotaRows,
      petugasRows,
      weightLines,
      linelessDeposits,
      transactionRows,
      pointsRows
    ] = await Promise.all([
      this.prisma.komunitas.count({
        where: {
          deletedAt: null,
          verificationStatus: { in: ['PENDING', 'REVIEW'] },
          ...(region ? { kecamatan: { equals: region, mode: 'insensitive' as const } } : {})
        }
      }),
      this.prisma.komunitas.findMany({
        where: counted,
        select: { createdAt: true }
      }),
      this.prisma.komunitasMembership.findMany({ where: countedAnggotaMembership(region), select: { userId: true, joinedAt: true } }),
      this.prisma.komunitasMembership.findMany({
        where: { role: 'PETUGAS', status: 'ACTIVE', komunitas: counted },
        select: { userId: true },
        distinct: ['userId']
      }),
      this.prisma.wasteTransactionLine.findMany({
        where: countedWeightLineWhere({ from: trendFrom }, region),
        select: { qty: true, transaction: { select: { weighedAt: true, createdAt: true } } }
      }),
      this.prisma.wasteTransaction.findMany({
        where: countedLinelessDepositWhere({ from: trendFrom }, region),
        select: { totalWeightKg: true, weighedAt: true, createdAt: true }
      }),
      this.prisma.wasteTransaction.findMany({ where: countedDepositWhere({ from: monthStart }, region), select: { id: true } }),
      this.prisma.pointsLedgerEntry.findMany({
        where: { type: 'EARN', createdAt: { gte: trendFrom }, membership: { komunitas: counted } },
        select: { createdAt: true, points: true }
      })
    ]);

    const weightEntries = [
      ...weightLines.map((l) => ({ date: depositDate(l.transaction), amount: toNumber(l.qty) })),
      ...linelessDeposits.map((t) => ({ date: depositDate(t), amount: toNumber(t.totalWeightKg) }))
    ];

    // Admin A1: dengan rentang, kartu "bulan ini" (berat, setoran, poin) dihitung untuk rentang itu, delta terhadap rentang sama panjang sebelumnya.
    let ranged: {
      weight: KpiMetric;
      transactions: number;
      points: KpiMetric;
      periode: { dateFrom: string; dateTo: string };
    } | null = null;
    if (hasRange(rangeQ)) {
      const r = parseReportRange(rangeQ.dateFrom, rangeQ.dateTo, now);
      const sumFor = async (range: { from: Date; to: Date }) => {
        const [w, wLineless, t, p] = await Promise.all([
          this.prisma.wasteTransactionLine.aggregate({ where: countedWeightLineWhere(range, region), _sum: { qty: true } }),
          this.prisma.wasteTransaction.aggregate({ where: countedLinelessDepositWhere(range, region), _sum: { totalWeightKg: true } }),
          this.prisma.wasteTransaction.count({ where: countedDepositWhere(range, region) }),
          this.prisma.pointsLedgerEntry.aggregate({
            where: { type: 'EARN', createdAt: { gte: range.from, lte: range.to }, membership: { komunitas: counted } },
            _sum: { points: true }
          })
        ]);
        return {
          weight: round2(toNumber(w._sum.qty) + toNumber(wLineless._sum.totalWeightKg)),
          transactions: t,
          points: p._sum.points ?? 0
        };
      };
      const [cur, prev] = await Promise.all([sumFor(r), sumFor(r.previous)]);
      ranged = {
        weight: {
          value: cur.weight,
          deltaPercent: deltaPercent(cur.weight, prev.weight),
          trend: flowMetric(weightEntries, monthKeys).trend
        },
        transactions: cur.transactions,
        points: {
          value: cur.points,
          deltaPercent: deltaPercent(cur.points, prev.points),
          trend: flowMetric(
            pointsRows.map((x) => ({ date: x.createdAt, amount: x.points })),
            monthKeys
          ).trend
        },
        periode: { dateFrom: r.from.toISOString(), dateTo: r.to.toISOString() }
      };
    }

    return {
      ...(ranged ? { periode: ranged.periode } : {}),
      totalKomunitas: cumulativeMetric(
        komunitasRows.map((r) => r.createdAt),
        monthKeys
      ),
      totalKomunitasPendingVerification,
      totalAnggota: cumulativeMetric(firstJoinPerUser(anggotaRows), monthKeys),
      totalPetugas: petugasRows.length,
      totalWasteWeightKgThisMonth: ranged?.weight ?? flowMetric(weightEntries, monthKeys),
      totalTransactionsThisMonth: ranged ? ranged.transactions : transactionRows.length,
      totalPointsAwardedThisMonth:
        ranged?.points ??
        flowMetric(
          pointsRows.map((r) => ({ date: r.createdAt, amount: r.points })),
          monthKeys
        )
    };
  }

  /** Grafik tren 6 bulan kalender WIB (sama dengan rentang tren KPI): berat masuk dan berat terverifikasi per bulan tanggal timbang. */
  async getWasteTrend(actorId?: string, rangeQ?: DashboardRange) {
    const region = await regionScopeForActor(this.prisma, actorId);
    const r = hasRange(rangeQ) ? parseReportRange(rangeQ.dateFrom, rangeQ.dateTo) : null;
    const from = r ? r.from : startOfMonthWib(new Date(), -5);

    const range = { from, ...(r ? { to: r.to } : {}) };
    const [lines, lineless] = await Promise.all([
      this.prisma.wasteTransactionLine.findMany({
        where: countedWeightLineWhere(range, region),
        select: { qty: true, transaction: { select: { weighedAt: true, createdAt: true, status: true } } }
      }),
      this.prisma.wasteTransaction.findMany({
        where: countedLinelessDepositWhere(range, region),
        select: { totalWeightKg: true, weighedAt: true, createdAt: true, status: true }
      })
    ]);

    const buckets = new Map<string, { totalWeightKg: number; processedKg: number }>();
    const add = (tx: { weighedAt: Date | null; createdAt: Date; status: string }, weight: number) => {
      const key = monthKeyWib(depositDate(tx));
      const bucket = buckets.get(key) ?? { totalWeightKg: 0, processedKg: 0 };
      bucket.totalWeightKg += weight;
      if (tx.status === 'VERIFIED') bucket.processedKg += weight;
      buckets.set(key, bucket);
    };
    for (const line of lines) add(line.transaction, toNumber(line.qty));
    for (const tx of lineless) add(tx, toNumber(tx.totalWeightKg));

    return Array.from(buckets.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([period, values]) => ({ period, totalWeightKg: round2(values.totalWeightKg), processedKg: round2(values.processedKg) }));
  }

  async getTopKomunitas(actorId?: string, rangeQ?: DashboardRange) {
    const region = await regionScopeForActor(this.prisma, actorId);
    const r = hasRange(rangeQ) ? parseReportRange(rangeQ.dateFrom, rangeQ.dateTo) : null;
    const range = r ? { from: r.from, to: r.to } : {};
    const [komunitasList, lines, lineless] = await Promise.all([
      this.prisma.komunitas.findMany({ where: countedKomunitas(region), select: { id: true, name: true, kecamatan: true } }),
      this.prisma.wasteTransactionLine.findMany({
        where: countedWeightLineWhere(range, region),
        select: { qty: true, transaction: { select: { komunitasId: true } } }
      }),
      this.prisma.wasteTransaction.findMany({
        where: countedLinelessDepositWhere(range, region),
        select: { komunitasId: true, totalWeightKg: true }
      })
    ]);
    const weightByKomunitas = new Map<string, number>();
    for (const line of lines) {
      const id = line.transaction.komunitasId;
      weightByKomunitas.set(id, (weightByKomunitas.get(id) ?? 0) + toNumber(line.qty));
    }
    for (const tx of lineless) {
      weightByKomunitas.set(tx.komunitasId, (weightByKomunitas.get(tx.komunitasId) ?? 0) + toNumber(tx.totalWeightKg));
    }

    return komunitasList
      .map((k) => ({
        id: k.id,
        name: k.name,
        kecamatan: k.kecamatan,
        totalWeightKg: round2(weightByKomunitas.get(k.id) ?? 0)
      }))
      .sort((a, b) => b.totalWeightKg - a.totalWeightKg)
      .slice(0, 5);
  }

  async getWasteTypeBreakdown(actorId?: string, rangeQ?: DashboardRange) {
    const region = await regionScopeForActor(this.prisma, actorId);
    const r = hasRange(rangeQ) ? parseReportRange(rangeQ.dateFrom, rangeQ.dateTo) : null;
    // Grouped by line-level wasteType (not the transaction's primary type) so a mixed
    // self-report (e.g. Plastik + Organik in one transaction) counts toward both, not just
    // whichever type contributed the most value. C16: same set and unit as the KPI (KG OUTPUT lines of counted deposits).
    const range = r ? { from: r.from, to: r.to } : {};
    const [grouped, groupedLineless] = await Promise.all([
      this.prisma.wasteTransactionLine.groupBy({
        by: ['wasteType'],
        where: countedWeightLineWhere(range, region),
        _sum: { qty: true }
      }),
      this.prisma.wasteTransaction.groupBy({
        by: ['wasteType'],
        where: countedLinelessDepositWhere(range, region),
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

  async getRecentActivity(actorId?: string, rangeQ?: DashboardRange) {
    const region = await regionScopeForActor(this.prisma, actorId);
    const r = hasRange(rangeQ) ? parseReportRange(rangeQ.dateFrom, rangeQ.dateTo) : null;
    const transactions = await this.prisma.wasteTransaction.findMany({
      where: {
        deletedAt: null,
        ...(r ? { createdAt: { gte: r.from, lte: r.to } } : {}),
        ...(region ? { komunitas: { kecamatan: { equals: region, mode: 'insensitive' as const } } } : {})
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
      include: {
        komunitas: { select: { name: true } },
        petugasMembership: { include: { user: { select: { name: true } } } }
      }
    });

    return transactions.map((tx) => ({
      id: tx.id,
      komunitasName: tx.komunitas.name,
      wasteType: tx.wasteType,
      totalWeightKg: toNumber(tx.totalWeightKg),
      createdAt: tx.createdAt,
      petugasName: tx.petugasMembership.user.name
    }));
  }
}
