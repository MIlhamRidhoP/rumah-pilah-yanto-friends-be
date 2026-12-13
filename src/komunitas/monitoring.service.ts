import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@green-community/database';
import { round2 } from '../common/report-metrics';
import { PrismaService } from '../prisma/prisma.service';
import { AnomaliService } from './anomali.service';
import { dayIndexToKey, endOfWibDay, parseWibDay, REKAP_MAKS_HARI, RekapService, startOfWibDay, wibDayIndex } from './rekap.service';

/**
 * Monitoring Pengurus (keputusan pemilik 11 Des No. 17): tabungan beredar sekarang, setoran vs penarikan per bulan, komposisi kg per jenis.
 * Hanya agregat (ledger + rekap), tanpa N+1. Rentang maksimal 12 bulan (366 hari), bulan menurut WIB.
 * Tahap 5b: `pembanding` (minggu/bulan/periode sebelumnya, hanya VERIFIED), `menunggu` (setoran/pencairan/sesi/anomali), saldoAkhir + poinDibagikan per bulan.
 */
@Injectable()
export class MonitoringService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rekap: RekapService,
    private readonly anomali: AnomaliService
  ) {}

  async get(komunitasId: string, query: { from?: string; to?: string }) {
    const k = await this.prisma.komunitas.findUnique({ where: { id: komunitasId }, select: { id: true, deletedAt: true } });
    if (!k || k.deletedAt) throw new NotFoundException('Komunitas tidak ditemukan');

    const today = wibDayIndex(new Date());
    const toDay = query.to ? parseWibDay(query.to, 'Tanggal akhir') : today;
    // Bawaan: 6 bulan kalender terakhir (awal bulan lima bulan lalu .. hari ini), tidak melebihi 366 hari.
    const d = new Date(toDay * 86400000);
    const defaultFrom = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 5, 1) / 86400000;
    const fromDay = query.from ? parseWibDay(query.from, 'Tanggal awal') : defaultFrom;
    if (fromDay > toDay) throw new BadRequestException('Tanggal awal tidak boleh melewati tanggal akhir');
    if (toDay - fromDay + 1 > REKAP_MAKS_HARI) throw new BadRequestException('Rentang monitoring maksimal 12 bulan');
    const dari = dayIndexToKey(fromDay);
    const sampai = dayIndexToKey(toDay);
    const start = startOfWibDay(fromDay);
    const end = endOfWibDay(toDay);

    // Pembanding (kalender WIB). Minggu = Senin..Minggu. Semua angka setoran hanya VERIFIED (sama dengan rekap).
    const now = new Date();
    const dow = (((today + 4) % 7) + 7) % 7; // 0 = Minggu (1 Jan 1970 = Kamis)
    const monday = today - ((dow + 6) % 7);
    const td = new Date(today * 86400000);
    const monthStart = Date.UTC(td.getUTCFullYear(), td.getUTCMonth(), 1) / 86400000;
    const prevMonthStart = Date.UTC(td.getUTCFullYear(), td.getUTCMonth() - 1, 1) / 86400000;
    const prevMonthEnd = monthStart - 1;
    const len = toDay - fromDay + 1;

    const [rekap, tabungan, penarikan, mingguLalu, mingguBerjalan, bulanLalu, bulanIni, periodeSebelumnya] = await Promise.all([
      this.rekap.rekap(komunitasId, { dari, sampai, granularitas: 'bulanan' }),
      // Saldo terakhir (entri buku dengan seq tertinggi) tiap ANGGOTA aktif komunitas ini; satu kueri.
      this.prisma.$queryRaw<{ total: Prisma.Decimal | null; bersaldo: bigint; anggota: bigint }[]>`
        SELECT COALESCE(SUM(l."balanceAfter"), 0) AS total,
               COUNT(*) FILTER (WHERE l."balanceAfter" > 0) AS bersaldo,
               COUNT(*) AS anggota
        FROM (
          SELECT DISTINCT ON (e."membershipId") e."membershipId", e."balanceAfter"
          FROM savings_ledger_entries e
          JOIN komunitas_memberships m ON m.id = e."membershipId"
          WHERE m."komunitasId" = ${komunitasId} AND m.role = 'ANGGOTA' AND m.status = 'ACTIVE'
          ORDER BY e."membershipId", e.seq DESC
        ) l`,
      // Penarikan (ledger PENARIKAN, bertanda negatif) per bulan WIB.
      this.prisma.$queryRaw<{ bulan: string; nilai: Prisma.Decimal; jumlah: bigint }[]>`
        SELECT to_char((e."occurredAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM') AS bulan,
               SUM(-e.amount) AS nilai, COUNT(*) AS jumlah
        FROM savings_ledger_entries e
        JOIN komunitas_memberships m ON m.id = e."membershipId"
        WHERE m."komunitasId" = ${komunitasId} AND e.type = 'PENARIKAN' AND e."occurredAt" >= ${start} AND e."occurredAt" <= ${end}
        GROUP BY 1`,
      this.rekap.totals(komunitasId, monday - 7, monday - 1),
      this.rekap.totals(komunitasId, monday, today),
      this.rekap.totals(komunitasId, prevMonthStart, prevMonthEnd),
      this.rekap.totals(komunitasId, monthStart, today),
      this.rekap.totals(komunitasId, fromDay - len, fromDay - 1)
    ]);
    const withdrawByMonth = new Map(penarikan.map((r) => [r.bulan, { nilai: Number(r.nilai), jumlah: Number(r.jumlah) }]));

    // Saldo akhir tiap bulan (jumlah saldo ANGGOTA aktif) dan poin dibagikan (EARN) per bulan WIB: dua kueri untuk semua bulan.
    const bulanKeys = rekap.tren.map((b) => b.kunci);
    const bulanEnds = rekap.tren.map((b) => endOfWibDay(parseWibDay(b.akhir, 'Akhir bulan')).toISOString());
    const [saldoBulan, poinBulan, menungguSetoran, pencairan, sesi, anomaliRes] = await Promise.all([
      this.prisma.$queryRaw<{ bulan: string; total: Prisma.Decimal; n: bigint }[]>`
        SELECT b.k AS bulan, COALESCE(SUM(l."balanceAfter"), 0) AS total, COUNT(l."balanceAfter") AS n
        FROM unnest(${bulanKeys}::text[], ${bulanEnds}::text[]) AS b(k, e)
        CROSS JOIN komunitas_memberships m
        LEFT JOIN LATERAL (
          SELECT x."balanceAfter" FROM savings_ledger_entries x
          WHERE x."membershipId" = m.id AND x."occurredAt" <= b.e::timestamp
          ORDER BY x.seq DESC LIMIT 1
        ) l ON true
        WHERE m."komunitasId" = ${komunitasId} AND m.role = 'ANGGOTA' AND m.status = 'ACTIVE'
        GROUP BY b.k`,
      this.prisma.$queryRaw<{ bulan: string; poin: bigint }[]>`
        SELECT to_char((p."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM') AS bulan, SUM(p.points) AS poin
        FROM points_ledger_entries p
        JOIN komunitas_memberships m ON m.id = p."membershipId"
        WHERE m."komunitasId" = ${komunitasId} AND p.type = 'EARN' AND p."createdAt" >= ${start} AND p."createdAt" <= ${end}
        GROUP BY 1`,
      // Setoran SUBMITTED (semua yang masih menunggu, tanpa batas tanggal): jumlah, kg (baris OUTPUT KG), nilai, poin EARN yang sudah tercatat.
      this.prisma.wasteTransaction.findMany({
        where: { komunitasId, deletedAt: null, status: 'SUBMITTED' },
        select: {
          totalValue: true,
          lines: { select: { direction: true, uom: true, qty: true } },
          pointsLedger: { where: { type: 'EARN' }, select: { points: true } }
        }
      }),
      this.prisma.savingsWithdrawalRequest.aggregate({
        where: { komunitasId, status: 'PENDING' },
        _count: { _all: true },
        _sum: { amount: true },
        _min: { createdAt: true }
      }),
      // Sesi timbang (tanggal WIB) di rentang yang punya setoran SUBMITTED/VERIFIED; "dicek" = ada baris weigh_session_checks (konsep sama dengan rekap/weigh-sessions).
      this.prisma.$queryRaw<{ tanggal: string }[]>`
        SELECT DISTINCT to_char((COALESCE(t."weighedAt", t."createdAt") AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD') AS tanggal
        FROM waste_transactions t
        WHERE t."komunitasId" = ${komunitasId} AND t."deletedAt" IS NULL AND t.status IN ('SUBMITTED', 'VERIFIED')
          AND COALESCE(t."weighedAt", t."createdAt") >= ${start} AND COALESCE(t."weighedAt", t."createdAt") <= ${end}`,
      this.anomali.list(komunitasId, { from: dari, to: sampai, status: 'all' })
    ]);
    const checks = await this.prisma.weighSessionCheck.findMany({
      where: { komunitasId, sessionDate: { gte: new Date(`${dari}T00:00:00.000Z`), lte: new Date(`${sampai}T00:00:00.000Z`) } },
      select: { sessionDate: true }
    });
    const checkedDates = new Set(checks.map((c) => c.sessionDate.toISOString().slice(0, 10)));
    const belumDicek = sesi
      .map((r) => r.tanggal)
      .filter((d) => !checkedDates.has(d))
      .sort();
    const saldoByMonth = new Map(saldoBulan.map((r) => [r.bulan, { total: Number(r.total), n: Number(r.n) }]));
    const poinByMonth = new Map(poinBulan.map((r) => [r.bulan, Number(r.poin)]));
    const sub = menungguSetoran.reduce(
      (a, t) => {
        for (const l of t.lines) if (l.direction === 'OUTPUT' && l.uom === 'KG') a.kg += Number(l.qty);
        a.nilai += Number(t.totalValue);
        a.poin += t.pointsLedger.reduce((x, e) => x + e.points, 0);
        return a;
      },
      { kg: 0, nilai: 0, poin: 0 }
    );

    const perBulan = rekap.tren.map((b) => {
      const w = withdrawByMonth.get(b.kunci);
      const saldo = saldoByMonth.get(b.kunci);
      return {
        bulan: b.kunci,
        mulai: b.mulai,
        akhir: b.akhir,
        penuh: b.penuh,
        setoran: { nilai: b.nilai, kg: b.kg, jumlah: b.setoran },
        penarikan: { nilai: w?.nilai ?? 0, jumlah: w?.jumlah ?? 0 },
        /** Jumlah saldo ANGGOTA aktif pada akhir bulan (atau akhir rentang untuk bulan terakhir); null bila buku tabungan belum punya data. */
        saldoAkhir: saldo && saldo.n > 0 ? saldo.total : null,
        poinDibagikan: poinByMonth.get(b.kunci) ?? 0
      };
    });

    const kunci = (day: number) => dayIndexToKey(day);
    const pecah = (t: { kg: number; nilai: number }) => ({ kg: t.kg, nilai: t.nilai });

    const row = tabungan[0];
    return {
      komunitasId,
      dari,
      sampai,
      diperbaruiPada: now.toISOString(),
      pembanding: {
        mingguLalu: { mulai: kunci(monday - 7), akhir: kunci(monday - 1), ...pecah(mingguLalu) },
        mingguBerjalan: { mulai: kunci(monday), sampai: kunci(today), ...pecah(mingguBerjalan), hariBerjalan: today - monday + 1 },
        bulanLalu: bulanLalu.setoran > 0 ? { bulan: kunci(prevMonthStart).slice(0, 7), ...pecah(bulanLalu) } : null,
        bulanIni: { bulan: kunci(monthStart).slice(0, 7), ...pecah(bulanIni), sampai: kunci(today) },
        periodeSebelumnya: { dari: kunci(fromDay - len), sampai: kunci(fromDay - 1), ...pecah(periodeSebelumnya) }
      },
      menunggu: {
        setoran: { jumlah: menungguSetoran.length, kg: round2(sub.kg), nilai: round2(sub.nilai), poin: sub.poin },
        pencairan: {
          jumlah: pencairan._count._all,
          nilai: Number(pencairan._sum.amount ?? 0),
          tertuaHari: pencairan._min.createdAt ? Math.floor((now.getTime() - pencairan._min.createdAt.getTime()) / 86400000) : null
        },
        sesiBelumDicek: { jumlah: belumDicek.length, terlama: belumDicek[0] ?? null },
        anomali: { belumDitinjau: anomaliRes.totalOpen, tinggi: anomaliRes.summaryTingkat.TINGGI.open }
      },
      tabunganBeredar: {
        jumlah: Number(row?.total ?? 0),
        anggotaBersaldo: Number(row?.bersaldo ?? 0),
        anggotaAktif: rekap.nasabahAktif.dariAnggotaAktif
      },
      perBulan,
      komposisi: rekap.perJenis.map((j) => ({
        catalogItemId: j.catalogItemId,
        sku: j.sku,
        nama: j.nama,
        kg: j.kg,
        pcs: j.pcs,
        nilai: j.nilai,
        porsiBerat: j.porsiBerat
      })),
      total: {
        setoranNilai: rekap.kpi.nilaiRupiah,
        setoranKg: rekap.kpi.totalKg,
        penarikanNilai: penarikan.reduce((s, r) => s + Number(r.nilai), 0)
      }
    };
  }
}
