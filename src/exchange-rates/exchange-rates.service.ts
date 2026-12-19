import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { adminReason, isAdminActor, notifyPengurusAdminChange, withAdminMark } from '../common/admin-ubah-data';
import { PrismaService } from '../prisma/prisma.service';
import { ulangBilaBentrokUnik } from '../common/retry-unik';

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Calendar month ("YYYY-MM") a moment falls in, in WIB (UTC+7) — the zone komunitas close their books in. */
export function monthKeyOf(date: Date): string {
  return new Date(date.getTime() + WIB_OFFSET_MS).toISOString().slice(0, 7);
}

export const DEFAULT_POINT_RATE_PERCENT = 10;

const toEntry = (r: { month: string; rupiahPerPoint: unknown; pointRatePercent: unknown; updatedAt: Date }) => ({
  month: r.month,
  rupiahPerPoint: Number(r.rupiahPerPoint),
  pointRatePercent: Number(r.pointRatePercent),
  updatedAt: r.updatedAt.toISOString()
});

const SUGGESTION_MIN_SETORAN = 3;
const SUGGESTION_MIN_RUPIAH_PER_POINT = 1;
const SUGGESTION_MAX_RUPIAH_PER_POINT = 1_000_000;

/** Awal hari (00:00 WIB) tepat `months` bulan kalender sebelum `now`, sebagai instan UTC. Tanggal 31 dijepit ke akhir bulan tujuan. */
export function wibStartMonthsAgo(now: Date, months: number): Date {
  const wib = new Date(now.getTime() + WIB_OFFSET_MS);
  const year = wib.getUTCFullYear();
  const monthIndex = wib.getUTCMonth() - months;
  const lastDay = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
  const day = Math.min(wib.getUTCDate(), lastDay);
  return new Date(Date.UTC(year, monthIndex, day) - WIB_OFFSET_MS);
}

export type RateSuggestion = {
  rupiahPerPoint: number | null;
  basis: { setoran: number; dariTanggal: string | null; sampaiTanggal: string | null; periode: '3_BULAN' | 'SEMUA' };
};

export type RateKey = { komunitasId: string; month: string };
export const rateMapKey = (komunitasId: string, month: string) => `${komunitasId}|${month}`;

@Injectable()
export class ExchangeRatesService {
  constructor(private readonly prisma: PrismaService) {}

  async list(komunitasId: string) {
    const rows = await this.prisma.exchangeRate.findMany({ where: { komunitasId }, orderBy: { month: 'desc' } });
    return rows.map(toEntry);
  }

  /**
   * Usulan kurs: rata-rata Rp per poin dari setoran VERIFIED komunitas (poin > 0, nilai > 0) = Σ nilai / Σ poin,
   * dibulatkan ke Rp 1 dan dijepit 1..1.000.000. Dasar 3 bulan terakhir (WIB); bila kurang dari 3 setoran,
   * seluruh riwayat; bila tetap tidak ada, rupiahPerPoint = null. Tidak ditulis ke mana pun.
   */
  async suggestion(komunitasId: string, now: Date = new Date()): Promise<RateSuggestion> {
    const rows = await this.prisma.wasteTransaction.findMany({
      where: { komunitasId, status: 'VERIFIED', deletedAt: null, totalValue: { gt: 0 } },
      select: {
        totalValue: true,
        weighedAt: true,
        createdAt: true,
        pointsLedger: { where: { type: 'EARN' }, select: { points: true } }
      }
    });
    const usable = rows
      .map((r) => ({
        value: Number(r.totalValue),
        points: r.pointsLedger.reduce((sum, e) => sum + e.points, 0),
        at: r.weighedAt ?? r.createdAt
      }))
      .filter((r) => r.points > 0 && r.value > 0 && r.at.getTime() <= now.getTime());

    const since = wibStartMonthsAgo(now, 3).getTime();
    const recent = usable.filter((r) => r.at.getTime() >= since);
    const periode = recent.length >= SUGGESTION_MIN_SETORAN ? ('3_BULAN' as const) : ('SEMUA' as const);
    const chosen = periode === '3_BULAN' ? recent : usable;
    if (chosen.length === 0) return { rupiahPerPoint: null, basis: { setoran: 0, dariTanggal: null, sampaiTanggal: null, periode } };

    const totalValue = chosen.reduce((sum, r) => sum + r.value, 0);
    const totalPoints = chosen.reduce((sum, r) => sum + r.points, 0);
    const rounded = Math.round(totalValue / totalPoints);
    const times = chosen.map((r) => r.at.getTime());
    return {
      rupiahPerPoint: Math.min(SUGGESTION_MAX_RUPIAH_PER_POINT, Math.max(SUGGESTION_MIN_RUPIAH_PER_POINT, rounded)),
      basis: {
        setoran: chosen.length,
        dariTanggal: new Date(Math.min(...times)).toISOString(),
        sampaiTanggal: new Date(Math.max(...times)).toISOString(),
        periode
      }
    };
  }

  /** Points share (% of a deposit's value) in force for a komunitas in a month; the 10% default when none was ever set. */
  async pointRatePercentFor(komunitasId: string, month: string): Promise<number> {
    const row = await this.prisma.exchangeRate.findFirst({
      where: { komunitasId, month: { lte: month } },
      orderBy: { month: 'desc' },
      select: { pointRatePercent: true }
    });
    return row ? Number(row.pointRatePercent) : DEFAULT_POINT_RATE_PERCENT;
  }

  /** Sets (or corrects) the rupiah-per-point rate for a month. A month can only be priced once it has started. */
  async set(
    komunitasId: string,
    month: string,
    rupiahPerPoint: number,
    actorId: string,
    pointRatePercent?: number,
    /** Admin A2 (D2): bila `actor` admin global, `reason` (5..300) wajib; audit memuat nilai lama→baru + byAdmin; Pengurus diberi notifikasi. */
    actor?: AuthUser,
    reason?: string
  ) {
    const adminWhy = actor && isAdminActor(actor) ? adminReason(actor, reason) : null;
    if (!MONTH_PATTERN.test(month)) throw new BadRequestException('Format bulan harus YYYY-MM');
    if (month > monthKeyOf(new Date())) throw new BadRequestException('Kurs belum bisa ditetapkan untuk bulan yang belum dimulai');
    // Omitted share carries over: this month's existing value, else the latest earlier one, else the default.
    const percent = pointRatePercent ?? (await this.pointRatePercentFor(komunitasId, month));
    const before =
      adminWhy !== null ? await this.prisma.exchangeRate.findUnique({ where: { komunitasId_month: { komunitasId, month } } }) : null;
    const row = await ulangBilaBentrokUnik(() =>
      this.prisma.exchangeRate.upsert({
        where: { komunitasId_month: { komunitasId, month } },
        update: { rupiahPerPoint, pointRatePercent: percent, setById: actorId },
        create: { komunitasId, month, rupiahPerPoint, pointRatePercent: percent, setById: actorId }
      })
    );
    await this.prisma.auditLog.create({
      data: {
        actorId,
        action: 'EXCHANGE_RATE_SET',
        entityType: 'Komunitas',
        entityId: komunitasId,
        komunitasId: komunitasId,
        diff:
          actor && adminWhy !== null
            ? withAdminMark(actor, {
                month,
                rupiahPerPoint,
                pointRatePercent: percent,
                from: before ? { rupiahPerPoint: Number(before.rupiahPerPoint), pointRatePercent: Number(before.pointRatePercent) } : null,
                to: { rupiahPerPoint, pointRatePercent: percent },
                reason: adminWhy
              })
            : { month, rupiahPerPoint, pointRatePercent: percent }
      }
    });
    if (actor && adminWhy !== null) {
      await notifyPengurusAdminChange(this.prisma, actor, komunitasId, `kurs rupiah ke poin bulan ${month}`, adminWhy, {
        aksi: 'EXCHANGE_RATE',
        month
      });
    }
    return toEntry(row);
  }

  /**
   * Effective rate for every (komunitas, month) pair given — one query, keyed by `rateMapKey`.
   * A rate stays in force until a newer one is set, so a month without its own row uses the latest
   * rate set at or before it; pairs with no such rate are absent (still "menunggu kurs").
   */
  async ratesFor(keys: RateKey[]): Promise<Map<string, number>> {
    const unique = [...new Map(keys.map((k) => [rateMapKey(k.komunitasId, k.month), k])).values()];
    if (unique.length === 0) return new Map();
    const rows = await this.prisma.exchangeRate.findMany({
      where: { komunitasId: { in: [...new Set(unique.map((k) => k.komunitasId))] } },
      orderBy: { month: 'desc' }
    });
    const result = new Map<string, number>();
    for (const k of unique) {
      const row = rows.find((r) => r.komunitasId === k.komunitasId && r.month <= k.month);
      if (row) result.set(rateMapKey(k.komunitasId, k.month), Number(row.rupiahPerPoint));
    }
    return result;
  }
}
