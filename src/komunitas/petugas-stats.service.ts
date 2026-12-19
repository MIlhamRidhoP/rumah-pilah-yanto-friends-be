import { BadRequestException, Injectable } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { depositDate, depositDateWhere, effectiveWeightKg } from '../common/report-metrics';
import { PrismaService } from '../prisma/prisma.service';
import { WeighSessionsService } from './weigh-sessions.service';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_RANGE_DAYS = 92;
const DAY_MS = 24 * 60 * 60 * 1000;

function wibDateKey(date: Date): string {
  return date.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
}

function parseDateStr(raw: string | undefined, label: string): string {
  if (!raw) throw new BadRequestException(`${label} wajib diisi (YYYY-MM-DD)`);
  const m = DATE_RE.exec(raw.trim());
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

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

type Bucket = { count: number; kg: number };
const newBucket = (): Bucket => ({ count: 0, kg: 0 });
function addTo(b: Bucket, kg: number) {
  b.count += 1;
  b.kg = round2(b.kg + kg);
}

/**
 * Statistik Petugas (frame 45131): HANYA setoran yang dicatat pemanggil sendiri di komunitas itu
 * (`recordedByMembershipId` = keanggotaan Petugas/Pengurus pemanggil). Tanggal = tanggal timbang WIB (cadangan createdAt),
 * status SUBMITTED + VERIFIED, tanpa yang dihapus. "kertas" = `metadata.sumber === 'KERTAS'`, selain itu "langsung".
 */
@Injectable()
export class PetugasStatsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly weighSessions: WeighSessionsService
  ) {}

  async stats(komunitasId: string, query: { from?: string; to?: string }, actor: AuthUser) {
    const from = parseDateStr(query.from, 'Tanggal awal');
    const to = parseDateStr(query.to, 'Tanggal akhir');
    if (from > to) throw new BadRequestException('Tanggal awal tidak boleh melewati tanggal akhir');
    const days = Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
    if (days > MAX_RANGE_DAYS) throw new BadRequestException(`Rentang tanggal maksimal ${MAX_RANGE_DAYS} hari`);

    const myMembershipIds = actor.memberships
      .filter((m) => m.komunitasId === komunitasId && (m.role === 'PETUGAS' || m.role === 'PENGURUS'))
      .map((m) => m.membershipId);

    const rows =
      myMembershipIds.length === 0
        ? []
        : await this.prisma.wasteTransaction.findMany({
            where: {
              komunitasId,
              deletedAt: null,
              status: { in: ['SUBMITTED', 'VERIFIED'] },
              recordedByMembershipId: { in: myMembershipIds },
              ...depositDateWhere({ from: new Date(`${from}T00:00:00.000+07:00`), to: new Date(`${to}T23:59:59.999+07:00`) })
            },
            select: {
              status: true,
              weighedAt: true,
              createdAt: true,
              totalWeightKg: true,
              metadata: true,
              lines: { select: { qty: true, uom: true, direction: true } }
            }
          });

    const perDayMap = new Map<string, Bucket>();
    for (let i = 0; i < days; i += 1)
      perDayMap.set(new Date(Date.parse(`${from}T00:00:00Z`) + i * DAY_MS).toISOString().slice(0, 10), newBucket());
    const total = newBucket();
    const langsung = newBucket();
    const kertas = newBucket();
    const menunggu = newBucket();

    for (const tx of rows) {
      const kg = effectiveWeightKg(tx);
      const day = perDayMap.get(wibDateKey(depositDate(tx)));
      if (!day) continue;
      addTo(day, kg);
      addTo(total, kg);
      const sumber = (tx.metadata as { sumber?: unknown } | null)?.sumber;
      addTo(sumber === 'KERTAS' ? kertas : langsung, kg);
      if (tx.status === 'SUBMITTED') addTo(menunggu, kg);
    }

    const sesi = await this.weighSessions.sessionProgress(komunitasId, from, to);
    return {
      from,
      to,
      perDay: [...perDayMap.entries()].map(([date, b]) => ({ date, count: b.count, kg: b.kg })),
      total,
      langsung,
      kertas,
      menunggu,
      sesi
    };
  }
}
