import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@green-community/database';
import { PENDING_OLDER_THAN_DAYS } from '../waste-transactions/waste-transactions-ringkasan.service';
import { COUNTED_DEPOSIT_STATUSES, depositDateWhere, round2, startOfMonthWib, WIB_OFFSET_MS } from '../common/report-metrics';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Admin A2: agregat per komunitas untuk daftar/detail/ekspor konsol Admin. Semua dihitung BATCH untuk himpunan id (tanpa N+1):
 * lima kueri tetap berapa pun jumlah baris. Satu definisi "perlu perhatian" dipakai bersama `KomunitasService.attention()`.
 */

/** Perlu perhatian (sama dengan `attention()`): komunitas APPROVED dengan setoran menunggu > 48 jam, tanpa staf aktif, atau disuspend. */
export function needsAttention(row: {
  verificationStatus: string;
  pendingOlderThan48h: number;
  noActiveStaff: boolean;
  suspended: boolean;
}): boolean {
  return row.verificationStatus === 'APPROVED' && (row.pendingOlderThan48h > 0 || row.noActiveStaff || row.suspended);
}

export interface AdminPeriod {
  from: Date;
  to: Date;
  /** YYYY-MM-DD menurut WIB, untuk ditampilkan kembali ke klien. */
  dateFrom: string;
  dateTo: string;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const wibDay = (d: Date) => new Date(d.getTime() + WIB_OFFSET_MS).toISOString().slice(0, 10);

/** Periode agregat: tanggal WIB `YYYY-MM-DD`; bawaan = bulan ini menurut WIB (A2-D7). 400 bila format salah atau terbalik. */
export function resolveAdminPeriod(dateFrom?: string, dateTo?: string, now = new Date()): AdminPeriod {
  const monthStart = startOfMonthWib(now);
  const monthEnd = new Date(startOfMonthWib(now, 1).getTime() - 1);
  for (const [label, v] of [
    ['dateFrom', dateFrom],
    ['dateTo', dateTo]
  ] as const) {
    if (v !== undefined && v !== '' && (!DATE_ONLY.test(v) || Number.isNaN(new Date(`${v}T00:00:00+07:00`).getTime()))) {
      throw new BadRequestException(`${label} harus berformat YYYY-MM-DD`);
    }
  }
  const from = dateFrom ? new Date(`${dateFrom}T00:00:00+07:00`) : monthStart;
  const to = dateTo ? new Date(`${dateTo}T23:59:59.999+07:00`) : monthEnd;
  if (from.getTime() > to.getTime()) throw new BadRequestException('dateFrom tidak boleh setelah dateTo');
  return { from, to, dateFrom: wibDay(from), dateTo: wibDay(to) };
}

export interface AdminKomunitasMetrics {
  weightKg: number;
  depositCount: number;
  pendingCount: number;
  pendingOlderThan48h: number;
  noActiveStaff: boolean;
}

/** Metrik per id komunitas: berat (baris OUTPUT KG) dan jumlah setoran dihitung (SUBMITTED + VERIFIED) pada periode, plus penanda perhatian. */
export async function loadAdminMetrics(
  prisma: PrismaService,
  ids: string[],
  period: Pick<AdminPeriod, 'from' | 'to'>,
  now = new Date()
): Promise<Map<string, AdminKomunitasMetrics>> {
  const out = new Map<string, AdminKomunitasMetrics>();
  if (ids.length === 0) return out;
  const cutoff = new Date(now.getTime() - PENDING_OLDER_THAN_DAYS * 24 * 60 * 60 * 1000);
  const pendingWhere: Prisma.WasteTransactionWhereInput = { komunitasId: { in: ids }, status: 'SUBMITTED', deletedAt: null };
  const [weights, deposits, pending, older, staff] = await Promise.all([
    // Berat: jumlah baris OUTPUT berat KG bila transaksi memiliki rincian; cadangan totalWeightKg untuk data lama tanpa baris.
    prisma.$queryRaw<{ komunitasId: string; kg: Prisma.Decimal | null }[]>`
      SELECT t."komunitasId" AS "komunitasId",
        COALESCE(SUM(CASE
          WHEN EXISTS (SELECT 1 FROM waste_transaction_lines lx WHERE lx."transactionId" = t.id)
            THEN COALESCE((
              SELECT SUM(l.qty) FROM waste_transaction_lines l
              WHERE l."transactionId" = t.id AND l.direction::text = 'OUTPUT' AND l.uom::text = 'KG'
            ), 0)
          ELSE t."totalWeightKg"
        END), 0) AS kg
      FROM waste_transactions t
      WHERE t."komunitasId" IN (${Prisma.join(ids)})
        AND t."deletedAt" IS NULL
        AND t.status::text IN ('SUBMITTED', 'VERIFIED')
        AND COALESCE(t."weighedAt", t."createdAt") >= ${period.from}
        AND COALESCE(t."weighedAt", t."createdAt") <= ${period.to}
      GROUP BY t."komunitasId"`,
    prisma.wasteTransaction.groupBy({
      by: ['komunitasId'],
      where: {
        komunitasId: { in: ids },
        deletedAt: null,
        status: { in: [...COUNTED_DEPOSIT_STATUSES] },
        ...depositDateWhere({ from: period.from, to: period.to })
      },
      _count: { _all: true }
    }),
    prisma.wasteTransaction.groupBy({ by: ['komunitasId'], where: pendingWhere, _count: { _all: true } }),
    prisma.wasteTransaction.groupBy({
      by: ['komunitasId'],
      where: { ...pendingWhere, createdAt: { lt: cutoff } },
      _count: { _all: true }
    }),
    prisma.komunitasMembership.groupBy({
      by: ['komunitasId'],
      where: { komunitasId: { in: ids }, status: 'ACTIVE', role: { in: ['PETUGAS', 'PENGURUS'] } },
      _count: { _all: true }
    })
  ]);
  const w = new Map(weights.map((r) => [r.komunitasId, Number(r.kg ?? 0)]));
  const d = new Map(deposits.map((r) => [r.komunitasId, r._count._all]));
  const p = new Map(pending.map((r) => [r.komunitasId, r._count._all]));
  const o = new Map(older.map((r) => [r.komunitasId, r._count._all]));
  const withStaff = new Set(staff.map((r) => r.komunitasId));
  for (const id of ids) {
    out.set(id, {
      weightKg: round2(w.get(id) ?? 0),
      depositCount: d.get(id) ?? 0,
      pendingCount: p.get(id) ?? 0,
      pendingOlderThan48h: o.get(id) ?? 0,
      noActiveStaff: !withStaff.has(id)
    });
  }
  return out;
}

export const ADMIN_DB_SORTS = ['name', 'verificationStatus', 'createdAt'] as const;
export const ADMIN_MEMORY_SORTS = ['weightKg', 'depositCount', 'pendingOlderThan48h', 'memberCount'] as const;
export type AdminMemorySort = (typeof ADMIN_MEMORY_SORTS)[number];
