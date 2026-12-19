import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@green-community/database';
import { PrismaService } from '../prisma/prisma.service';
import { depositDate, effectiveWeightKg, round2, WIB_OFFSET_MS } from '../common/report-metrics';
import { wasteTypeText } from '../waste-transactions/waste-type-label';

export type RekapGranularitas = 'harian' | 'mingguan' | 'bulanan';

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86400000;
/** Rentang terpanjang yang boleh diminta (hari, inklusif). Sama dengan batas "maks 12 bulan" pada kontrak usulan 09 bagian 9. */
export const REKAP_MAKS_HARI = 366;
/** BUTUH KEPUTUSAN: definisi nasabah aktif tidak tertulis di HANDOFF; dipakai "anggota ACTIVE dengan setoran terverifikasi dalam 30 hari". */
export const NASABAH_AKTIF_HARI = 30;

/** Tanggal kalender WIB (YYYY-MM-DD) menjadi indeks hari (jumlah hari sejak 1970-01-01, kalender WIB). */
export function parseWibDay(raw: string, label: string): number {
  const m = DATE_RE.exec((raw ?? '').trim());
  if (!m) throw new BadRequestException(`${label} harus berformat YYYY-MM-DD`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const t = Date.UTC(y, mo - 1, d);
  const check = new Date(t);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() + 1 !== mo || check.getUTCDate() !== d) {
    throw new BadRequestException(`${label} bukan tanggal kalender yang sah`);
  }
  return t / DAY_MS;
}

/** Indeks hari WIB untuk sebuah instan. */
export function wibDayIndex(date: Date): number {
  return Math.floor((date.getTime() + WIB_OFFSET_MS) / DAY_MS);
}

export function dayIndexToKey(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** Awal hari WIB (00:00 WIB) sebagai instan UTC. */
export function startOfWibDay(day: number): Date {
  return new Date(day * DAY_MS - WIB_OFFSET_MS);
}

/** Akhir hari WIB (tepat sebelum 00:00 WIB hari berikutnya). */
export function endOfWibDay(day: number): Date {
  return new Date((day + 1) * DAY_MS - WIB_OFFSET_MS - 1);
}

/** Hari Minggu pada atau sebelum hari ini (kalender WIB); 1 Jan 1970 = Kamis, jadi indeks 0 = Kamis. */
function weekStartDay(day: number): number {
  const dow = (((day + 4) % 7) + 7) % 7; // 0 = Minggu
  return day - dow;
}

function monthStartDay(day: number): number {
  const d = new Date(day * DAY_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / DAY_MS;
}

function monthEndDay(day: number): number {
  const d = new Date(day * DAY_MS);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / DAY_MS - 1;
}

interface Bucket {
  kunci: string;
  mulai: string;
  akhir: string;
  penuh: boolean;
  kg: number;
  nilai: number;
  setoran: number;
}

export interface Totals {
  kg: number;
  nilai: number;
  poin: number;
  setoran: number;
  anggotaMenyetor: number;
}

/**
 * Agregat per komunitas untuk layar Rekap dan Monitoring Pengurus 1.0 (hanya baca).
 *
 * Definisi (mengikuti `src/common/report-metrics.ts`, hanya status diperketat):
 * - Setoran yang dihitung: status VERIFIED saja (R2), tidak dihapus (`deletedAt` null), komunitas ini saja.
 *   Laporan admin menghitung SUBMITTED + VERIFIED; di sini menunggu verifikasi dilaporkan terpisah (`menunggu`).
 * - Tanggal setoran: `weighedAt`, cadangan `createdAt` (sama dengan laporan admin / dashboard), hari dan minggu menurut WIB;
 *   minggu dimulai Minggu (sama dengan `periodKey` di ReportsService dan dengan frame desain 1-7, 8-14, 15-18 Nov).
 * - Berat: baris OUTPUT bersatuan KG. Nilai rupiah: `totalValue` setoran. Poin: entri buku poin EARN yang masih menempel
 *   pada setoran itu (koreksi memindahkan entri lama menjadi ADJUST tanpa setoran, jadi tidak terhitung dua kali).
 */
@Injectable()
export class RekapService {
  constructor(private readonly prisma: PrismaService) {}

  private async assertKomunitas(komunitasId: string) {
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { id: true, deletedAt: true } });
    if (!k || k.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');
  }

  private depositWhere(
    komunitasId: string,
    fromDay: number,
    toDay: number,
    status: 'VERIFIED' | 'SUBMITTED'
  ): Prisma.WasteTransactionWhereInput {
    const window = { gte: startOfWibDay(fromDay), lte: endOfWibDay(toDay) };
    return {
      komunitasId,
      deletedAt: null,
      status,
      OR: [{ weighedAt: window }, { weighedAt: null, createdAt: window }]
    };
  }

  async totals(komunitasId: string, fromDay: number, toDay: number): Promise<Totals> {
    const txs = await this.prisma.wasteTransaction.findMany({
      where: this.depositWhere(komunitasId, fromDay, toDay, 'VERIFIED'),
      select: {
        totalWeightKg: true,
        totalValue: true,
        anggotaMembershipId: true,
        lines: { select: { direction: true, uom: true, qty: true } },
        pointsLedger: { where: { type: 'EARN' }, select: { points: true } }
      }
    });
    let kg = 0;
    let nilai = 0;
    let poin = 0;
    const anggota = new Set<string>();
    for (const t of txs) {
      kg += effectiveWeightKg(t);
      nilai += Number(t.totalValue);
      poin += t.pointsLedger.reduce((s, e) => s + e.points, 0);
      if (t.anggotaMembershipId) anggota.add(t.anggotaMembershipId);
    }
    return { kg: round2(kg), nilai: round2(nilai), poin, setoran: txs.length, anggotaMenyetor: anggota.size };
  }

  /** Kerangka bucket (nol) untuk seluruh rentang, dipotong pada batas rentang yang diminta. */
  private makeBuckets(
    fromDay: number,
    toDay: number,
    granularitas: RekapGranularitas
  ): { buckets: Bucket[]; keyOf: (day: number) => string } {
    const buckets = new Map<string, Bucket>();
    const keyOf = (day: number): string => {
      if (granularitas === 'harian') return dayIndexToKey(day);
      if (granularitas === 'mingguan') return dayIndexToKey(weekStartDay(day));
      return dayIndexToKey(monthStartDay(day)).slice(0, 7);
    };
    for (let day = fromDay; day <= toDay; day++) {
      const key = keyOf(day);
      if (buckets.has(key)) continue;
      let naturalStart = day;
      let naturalEnd = day;
      if (granularitas === 'mingguan') {
        naturalStart = weekStartDay(day);
        naturalEnd = naturalStart + 6;
      } else if (granularitas === 'bulanan') {
        naturalStart = monthStartDay(day);
        naturalEnd = monthEndDay(day);
      }
      const mulai = Math.max(naturalStart, fromDay);
      const akhir = Math.min(naturalEnd, toDay);
      buckets.set(key, {
        kunci: key,
        mulai: dayIndexToKey(mulai),
        akhir: dayIndexToKey(akhir),
        penuh: mulai === naturalStart && akhir === naturalEnd,
        kg: 0,
        nilai: 0,
        setoran: 0
      });
    }
    return { buckets: Array.from(buckets.values()), keyOf };
  }

  async rekap(komunitasId: string, query: { dari?: string; sampai?: string; granularitas?: string }) {
    await this.assertKomunitas(komunitasId);

    const granularitas = (query.granularitas ?? 'mingguan') as RekapGranularitas;
    if (!['harian', 'mingguan', 'bulanan'].includes(granularitas)) {
      throw new BadRequestException('granularitas harus harian, mingguan, atau bulanan');
    }
    const today = wibDayIndex(new Date());
    const toDay = query.sampai ? parseWibDay(query.sampai, 'Tanggal akhir') : today;
    const fromDay = query.dari ? parseWibDay(query.dari, 'Tanggal awal') : monthStartDay(toDay);
    if (fromDay > toDay) throw new BadRequestException('Tanggal awal tidak boleh melewati tanggal akhir');
    if (toDay - fromDay + 1 > REKAP_MAKS_HARI) throw new BadRequestException('Rentang rekap maksimal 12 bulan');

    // Periode pembanding: rentang sepanjang sama persis tepat sebelum rentang ini.
    const panjang = toDay - fromDay + 1;
    const prevFrom = fromDay - panjang;
    const prevTo = fromDay - 1;

    const [txs, menunggu, ini, sebelumnya, nasabahAktif, sesi] = await Promise.all([
      this.prisma.wasteTransaction.findMany({
        where: this.depositWhere(komunitasId, fromDay, toDay, 'VERIFIED'),
        select: {
          wasteType: true,
          totalWeightKg: true,
          totalValue: true,
          weighedAt: true,
          createdAt: true,
          anggotaMembershipId: true,
          petugasMembershipId: true,
          recordedByMembershipId: true,
          lines: {
            select: {
              direction: true,
              uom: true,
              qty: true,
              subtotal: true,
              material: true,
              catalogItemId: true,
              catalogItem: { select: { sku: true, name: true } }
            }
          },
          pointsLedger: { where: { type: 'EARN' }, select: { points: true } }
        }
      }),
      this.prisma.wasteTransaction.findMany({
        where: this.depositWhere(komunitasId, fromDay, toDay, 'SUBMITTED'),
        select: { totalWeightKg: true, totalValue: true, lines: { select: { direction: true, uom: true, qty: true } } }
      }),
      this.totals(komunitasId, fromDay, toDay),
      this.totals(komunitasId, prevFrom, prevTo),
      this.nasabahAktifTanpaCek(komunitasId),
      this.sesiTimbang(komunitasId, fromDay, toDay)
    ]);

    const { buckets, keyOf } = this.makeBuckets(fromDay, toDay, granularitas);
    const bucketByKey = new Map(buckets.map((b) => [b.kunci, b]));

    const perJenis = new Map<
      string,
      { catalogItemId: string | null; sku: string | null; nama: string; kg: number; pcs: number; nilai: number }
    >();
    const perPetugas = new Map<string, { membershipId: string; setoran: number; kg: number; nilai: number }>();

    for (const t of txs) {
      let kgTx = 0;
      if (t.lines.length === 0) {
        const legacyKg = Number(t.totalWeightKg);
        kgTx = legacyKg;
        const key = `lain:${t.wasteType}`;
        const row = perJenis.get(key) ?? {
          catalogItemId: null,
          sku: null,
          nama: wasteTypeText(t.wasteType),
          kg: 0,
          pcs: 0,
          nilai: 0
        };
        row.kg += legacyKg;
        row.nilai += Number(t.totalValue);
        perJenis.set(key, row);
      } else {
        for (const l of t.lines) {
          if (l.direction !== 'OUTPUT') continue;
          const key = l.catalogItemId ?? `lain:${l.material}`;
          const row = perJenis.get(key) ?? {
            catalogItemId: l.catalogItemId,
            sku: l.catalogItem?.sku ?? null,
            nama: l.catalogItem?.name ?? l.material,
            kg: 0,
            pcs: 0,
            nilai: 0
          };
          if (l.uom === 'KG') {
            row.kg += Number(l.qty);
            kgTx += Number(l.qty);
          } else {
            row.pcs += Number(l.qty);
          }
          row.nilai += Number(l.subtotal);
          perJenis.set(key, row);
        }
      }
      const bucket = bucketByKey.get(keyOf(wibDayIndex(depositDate(t))));
      if (bucket) {
        bucket.kg += kgTx;
        bucket.nilai += Number(t.totalValue);
        bucket.setoran += 1;
      }
      const pencatat = t.recordedByMembershipId ?? t.petugasMembershipId;
      const p = perPetugas.get(pencatat) ?? { membershipId: pencatat, setoran: 0, kg: 0, nilai: 0 };
      p.setoran += 1;
      p.kg += kgTx;
      p.nilai += Number(t.totalValue);
      perPetugas.set(pencatat, p);
    }

    const totalKgJenis = Array.from(perJenis.values()).reduce((s, r) => s + r.kg, 0);
    const jenis = Array.from(perJenis.values())
      .sort((a, b) => b.kg - a.kg || b.nilai - a.nilai)
      .map((r) => ({
        catalogItemId: r.catalogItemId,
        sku: r.sku,
        nama: r.nama,
        kg: round2(r.kg),
        pcs: round2(r.pcs),
        nilai: round2(r.nilai),
        porsiBerat: totalKgJenis > 0 ? round2((r.kg / totalKgJenis) * 100) : 0
      }));

    const pencatatRows = await this.prisma.komunitasMembership.findMany({
      where: { id: { in: Array.from(perPetugas.keys()) } },
      select: { id: true, role: true, user: { select: { id: true, name: true } } }
    });
    const pencatatById = new Map(pencatatRows.map((m) => [m.id, m]));
    const petugas = Array.from(perPetugas.values())
      .sort((a, b) => b.kg - a.kg || b.setoran - a.setoran)
      .map((p) => ({
        membershipId: p.membershipId,
        userId: pencatatById.get(p.membershipId)?.user.id ?? null,
        nama: pencatatById.get(p.membershipId)?.user.name ?? null,
        peran: pencatatById.get(p.membershipId)?.role ?? null,
        setoran: p.setoran,
        kg: round2(p.kg),
        nilai: round2(p.nilai)
      }));

    let menungguKg = 0;
    let menungguNilai = 0;
    for (const t of menunggu) {
      menungguKg += effectiveWeightKg(t);
      menungguNilai += Number(t.totalValue);
    }

    return {
      komunitasId,
      dari: dayIndexToKey(fromDay),
      sampai: dayIndexToKey(toDay),
      granularitas,
      kpi: {
        totalKg: ini.kg,
        setoranTerverifikasi: ini.setoran,
        nilaiRupiah: ini.nilai,
        poinDiberikan: ini.poin,
        anggotaMenyetor: ini.anggotaMenyetor,
        rataKgPerSetoran: ini.setoran > 0 ? round2(ini.kg / ini.setoran) : 0,
        sesiTimbang: sesi.jumlah,
        sesiTerakhir: sesi.terakhir
      },
      menunggu: { setoran: menunggu.length, kg: round2(menungguKg), nilaiRupiah: round2(menungguNilai) },
      periodeSebelumnya: {
        dari: dayIndexToKey(prevFrom),
        sampai: dayIndexToKey(prevTo),
        totalKg: sebelumnya.kg,
        setoranTerverifikasi: sebelumnya.setoran,
        nilaiRupiah: sebelumnya.nilai,
        poinDiberikan: sebelumnya.poin,
        anggotaMenyetor: sebelumnya.anggotaMenyetor
      },
      tren: buckets.map((b) => ({ ...b, kg: round2(b.kg), nilai: round2(b.nilai) })),
      perJenis: jenis,
      perPetugas: petugas,
      nasabahAktif
    };
  }

  /** Hari timbang berbeda (WIB) yang punya setoran terverifikasi di rentang, dan tanggal terakhirnya. */
  private async sesiTimbang(komunitasId: string, fromDay: number, toDay: number) {
    const rows = await this.prisma.wasteTransaction.findMany({
      where: this.depositWhere(komunitasId, fromDay, toDay, 'VERIFIED'),
      select: { weighedAt: true, createdAt: true }
    });
    const days = new Set<number>();
    for (const r of rows) days.add(wibDayIndex(depositDate(r)));
    const terakhir = days.size > 0 ? Math.max(...days) : null;
    return { jumlah: days.size, terakhir: terakhir === null ? null : dayIndexToKey(terakhir) };
  }

  private async nasabahAktifTanpaCek(komunitasId: string) {
    const today = wibDayIndex(new Date());
    const fromDay = today - (NASABAH_AKTIF_HARI - 1);
    const [anggotaAktif, rows] = await Promise.all([
      this.prisma.komunitasMembership.count({ where: { komunitasId, role: 'ANGGOTA', status: 'ACTIVE' } }),
      this.prisma.wasteTransaction.findMany({
        where: {
          ...this.depositWhere(komunitasId, fromDay, today, 'VERIFIED'),
          anggotaMembership: { role: 'ANGGOTA', status: 'ACTIVE' }
        },
        select: { anggotaMembershipId: true }
      })
    ]);
    const aktif = new Set(rows.map((r) => r.anggotaMembershipId).filter((id): id is string => !!id));
    return { jumlah: aktif.size, dariAnggotaAktif: anggotaAktif, jendelaHari: NASABAH_AKTIF_HARI };
  }

  /**
   * O1: nasabah aktif = anggota (peran ANGGOTA, status ACTIVE) dengan minimal satu setoran terverifikasi dalam
   * 30 hari terakhir (WIB, termasuk hari ini). BUTUH KEPUTUSAN: definisi ini asumsi, tidak tertulis di HANDOFF.
   */
  async nasabahAktif(komunitasId: string) {
    await this.assertKomunitas(komunitasId);
    return { komunitasId, ...(await this.nasabahAktifTanpaCek(komunitasId)) };
  }
}
