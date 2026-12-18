/**
 * PERBAIKAN-8 (C11, C16, UD02/A16, UD24, E02, E05): satu definisi angka di Dashboard, Laporan, Peringkat, dan profil komunitas.
 * - Setoran dihitung = SUBMITTED + VERIFIED (K6), komunitas disetujui dan tidak disuspend/dihapus, tanggal = weighedAt (cadangan createdAt).
 * - Berat = baris OUTPUT bersatuan KG (bukan totalWeightKg).
 * - Anggota = orang unik berkeanggotaan ACTIVE.
 * - Lambang komunitas: achievements mengirim totalPointsAllTime (jumlah EARN, sama dengan Peringkat).
 * Berjalan di rumahpilah_test. Jalankan: pnpm exec tsx --test src/reports/metrik-angka.spec.ts
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DashboardService } from '../dashboard/dashboard.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit
} from '../savings/test-support';
import { UsersService } from '../users/users.service';
import { ReportsService } from './reports.service';

let prisma: PrismaService;
let dashboard: DashboardService;
let reports: ReportsService;
let leaderboard: LeaderboardService;
let komunitasService: KomunitasService;

/** Rentang jauh di masa lalu: hanya fixture spec ini yang bertanggal timbang di sana, jadi angka laporan bisa diuji persis. */
const Y = 2001;
const inYear = (month: number, day = 15) => new Date(Date.UTC(Y, month - 1, day, 5));
const RANGE = { from: new Date(Date.UTC(Y, 0, 1)).toISOString(), to: new Date(Date.UTC(Y, 11, 31, 23)).toISOString() };

async function komunitas(opts: { status?: 'APPROVED' | 'PENDING'; suspended?: boolean; kecamatan?: string } = {}) {
  const k = await makeKomunitas(prisma);
  return prisma.komunitas.update({
    where: { id: k.id },
    data: {
      verificationStatus: opts.status ?? 'APPROVED',
      kecamatan: opts.kecamatan ?? `Uji-${randomUUID().slice(0, 8)}`,
      ...(opts.suspended ? { suspendedAt: new Date() } : {})
    }
  });
}

async function setup(opts: Parameters<typeof komunitas>[0] = {}) {
  const k = await komunitas(opts);
  const petugasUser = await makeUser(prisma);
  const anggotaUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, k.id, 'PETUGAS');
  const anggota = await makeMembership(prisma, anggotaUser.id, k.id, 'ANGGOTA');
  return { k, petugas, anggota, anggotaUser };
}

interface Line {
  qty: number;
  uom?: 'KG' | 'PCS';
  direction?: 'INPUT' | 'OUTPUT';
  wasteType?: 'PLASTIK' | 'KERTAS';
}

async function deposit(
  ctx: { k: { id: string }; petugas: { id: string }; anggota: { id: string } },
  opts: {
    status?: 'SUBMITTED' | 'VERIFIED' | 'REJECTED';
    weighedAt?: Date | null;
    totalWeightKg?: number;
    lines?: Line[];
    totalValue?: number;
  }
) {
  const lines = opts.lines ?? [{ qty: 2 }];
  const d = await prisma.wasteTransaction.create({
    data: {
      komunitasId: ctx.k.id,
      petugasMembershipId: ctx.petugas.id,
      anggotaMembershipId: ctx.anggota.id,
      wasteType: 'PLASTIK',
      status: opts.status ?? 'VERIFIED',
      totalWeightKg: opts.totalWeightKg ?? lines.reduce((s, l) => s + l.qty, 0),
      totalValue: opts.totalValue ?? 1000,
      ...(opts.weighedAt !== undefined ? { weighedAt: opts.weighedAt } : {}),
      lines: {
        create: lines.map((l) => ({
          material: 'Bahan uji',
          wasteType: l.wasteType ?? 'PLASTIK',
          direction: l.direction ?? 'OUTPUT',
          qty: l.qty,
          uom: l.uom ?? 'KG',
          unitPrice: 0,
          subtotal: 0
        }))
      }
    }
  });
  trackDeposit(d.id);
  return d;
}

async function earn(membershipId: string, points: number, type: 'EARN' | 'ADJUST' | 'REDEEM' = 'EARN') {
  await prisma.pointsLedgerEntry.create({ data: { membershipId, type, points, balanceAfter: 0, description: 'uji' } });
}

const monthKgNow = async () => (await dashboard.getKpis()).totalWasteWeightKgThisMonth.value;

before(async () => {
  prisma = await createTestPrisma();
  dashboard = new DashboardService(prisma);
  reports = new ReportsService(prisma);
  leaderboard = new LeaderboardService(prisma);
  komunitasService = new KomunitasService(prisma, null as never, null as never, null as never);
});

after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('C11/C16/UD24: Laporan admin memakai satu definisi setoran dan berat', () => {
  it('ringkasan_hanya_menghitung_menunggu_dan_terverifikasi_dari_komunitas_aktif_menurut_tanggal_timbang', async () => {
    const ok = await setup();
    const suspended = await setup({ suspended: true });
    await deposit(ok, { status: 'VERIFIED', weighedAt: inYear(3), lines: [{ qty: 4 }] });
    await deposit(ok, { status: 'SUBMITTED', weighedAt: inYear(4), lines: [{ qty: 1.5 }] });
    await deposit(ok, { status: 'REJECTED', weighedAt: inYear(4), lines: [{ qty: 100 }] });
    await deposit(suspended, { status: 'VERIFIED', weighedAt: inYear(5), lines: [{ qty: 50 }] });
    // dicatat hari ini, tetapi ditimbang di luar rentang: tidak masuk rentang 2001
    await deposit(ok, { status: 'VERIFIED', weighedAt: new Date(Date.UTC(Y + 1, 1, 1)), lines: [{ qty: 7 }] });

    const s = await reports.getSummary(RANGE.from, RANGE.to);
    assert.equal(s.totalWeightKg, 5.5);
    assert.equal(s.totalTransactions, 2);
  });

  it('berat_dari_baris_KG_OUTPUT_bukan_totalWeightKg', async () => {
    const ok = await setup();
    await deposit(ok, {
      weighedAt: inYear(6),
      totalWeightKg: 50000,
      lines: [{ qty: 1 }, { qty: 3, uom: 'PCS' }, { qty: 9, direction: 'INPUT' }]
    });
    const s = await reports.getSummary(new Date(Date.UTC(Y, 5, 1)).toISOString(), new Date(Date.UTC(Y, 5, 30)).toISOString());
    assert.equal(s.totalWeightKg, 1);
  });

  it('setoran_lama_tanpa_baris_tetap_dihitung_lewat_totalWeightKg_di_laporan_dan_bulanan', async () => {
    const ok = await setup();
    const now = new Date();
    const d = await prisma.wasteTransaction.create({
      data: {
        komunitasId: ok.k.id,
        petugasMembershipId: ok.petugas.id,
        anggotaMembershipId: ok.anggota.id,
        wasteType: 'BESI',
        status: 'VERIFIED',
        totalWeightKg: 14,
        totalValue: 112000,
        weighedAt: now
      }
    });
    trackDeposit(d.id);
    const from = new Date(now.getTime() - 60_000).toISOString();
    const to = new Date(now.getTime() + 60_000).toISOString();
    const [summary, byType, monthly] = await Promise.all([
      reports.getSummary(from, to, undefined, { komunitasId: ok.k.id }),
      reports.getByWasteType(from, to, undefined, { komunitasId: ok.k.id }),
      komunitasService.monthlySummary(ok.k.id)
    ]);
    assert.equal(summary.totalWeightKg, 14);
    assert.equal(byType.find((t) => t.wasteType === 'BESI')?.totalWeightKg, 14);
    assert.equal(monthly.totalWeightKg, 14);
  });

  it('breakdown_wilayah_dan_jenis_mengikuti_rentang_dan_aturan_yang_sama', async () => {
    const ok = await setup();
    await deposit(ok, {
      weighedAt: inYear(8),
      lines: [{ qty: 2 }, { qty: 6, wasteType: 'KERTAS' }, { qty: 5, uom: 'PCS', wasteType: 'KERTAS' }]
    });
    await deposit(ok, { status: 'REJECTED', weighedAt: inYear(8), lines: [{ qty: 40 }] });
    await deposit(ok, { weighedAt: new Date(Date.UTC(Y + 1, 2, 1)), lines: [{ qty: 30 }] });
    const from = new Date(Date.UTC(Y, 7, 1)).toISOString();
    const to = new Date(Date.UTC(Y, 7, 31)).toISOString();

    const regions = await reports.getByRegion(from, to);
    const mine = regions.find((r) => r.kecamatan === ok.k.kecamatan);
    assert.equal(mine?.totalWeightKg, 8);

    const types = await reports.getByWasteType(from, to);
    const kertas = types.find((t) => t.wasteType === 'KERTAS');
    const plastik = types.find((t) => t.wasteType === 'PLASTIK');
    assert.equal(kertas?.totalWeightKg, 6);
    assert.equal(plastik?.totalWeightKg, 2);
    assert.equal(kertas?.percentage, 75);
  });

  it('wilayah_menyertakan_pangsa_dari_total', async () => {
    const a = await setup();
    const b = await setup();
    await deposit(a, { weighedAt: inYear(10), lines: [{ qty: 3 }] });
    await deposit(b, { weighedAt: inYear(10), lines: [{ qty: 1 }] });
    const regions = await reports.getByRegion(new Date(Date.UTC(Y, 9, 1)).toISOString(), new Date(Date.UTC(Y, 9, 31)).toISOString());
    assert.equal(regions.find((r) => r.kecamatan === a.k.kecamatan)?.percentage, 75);
    assert.equal(regions.find((r) => r.kecamatan === b.k.kecamatan)?.percentage, 25);
  });
});

describe('C11/C16/UD02: Dashboard admin', () => {
  it('bulan_ini_menurut_tanggal_timbang_tanpa_ditolak_dan_tanpa_komunitas_disuspend', async () => {
    const before = await dashboard.getKpis();
    const ok = await setup();
    const suspended = await setup({ suspended: true });
    const now = new Date();
    const lastMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 10));
    await deposit(ok, { status: 'VERIFIED', weighedAt: now, lines: [{ qty: 2 }] });
    await deposit(ok, { status: 'SUBMITTED', weighedAt: null, lines: [{ qty: 1 }] }); // data lama: cadangan createdAt
    await deposit(ok, { status: 'REJECTED', weighedAt: now, lines: [{ qty: 30 }] });
    await deposit(ok, { status: 'VERIFIED', weighedAt: lastMonth, lines: [{ qty: 5 }] }); // diisi mundur
    await deposit(suspended, { status: 'VERIFIED', weighedAt: now, lines: [{ qty: 70 }] });
    await deposit(ok, { status: 'VERIFIED', weighedAt: now, totalWeightKg: 50000, lines: [{ qty: 1 }, { qty: 4, uom: 'PCS' }] });

    const after = await dashboard.getKpis();
    assert.equal(Math.round((after.totalWasteWeightKgThisMonth.value - before.totalWasteWeightKgThisMonth.value) * 100) / 100, 4);
    assert.equal(after.totalTransactionsThisMonth - before.totalTransactionsThisMonth, 3);
    const prevIdx = after.totalWasteWeightKgThisMonth.trend.length - 2;
    assert.equal(
      Math.round((after.totalWasteWeightKgThisMonth.trend[prevIdx] - before.totalWasteWeightKgThisMonth.trend[prevIdx]) * 100) / 100,
      5
    );
  });

  it('grafik_tren_bulan_ini_sama_dengan_KPI_bulan_ini', async () => {
    const kpiKg = await monthKgNow();
    const trend = await dashboard.getWasteTrend();
    const now = new Date();
    const key = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const bar = trend.find((t) => t.period === key)?.totalWeightKg ?? 0;
    assert.equal(Math.round(bar * 100) / 100, Math.round(kpiKg * 100) / 100);
  });

  it('anggota_aktif_menghitung_orang_unik_dengan_keanggotaan_ACTIVE', async () => {
    const before = await dashboard.getKpis();
    const a = await setup();
    const b = await setup();
    // orang yang sama juga Anggota di komunitas b: tetap satu orang
    await makeMembership(prisma, a.anggotaUser.id, b.k.id, 'ANGGOTA');
    // keanggotaan nonaktif tidak dihitung
    const gone = await makeUser(prisma);
    const goneM = await makeMembership(prisma, gone.id, a.k.id, 'ANGGOTA');
    await prisma.komunitasMembership.update({ where: { id: goneM.id }, data: { status: 'INACTIVE' } });
    // anggota komunitas yang belum disetujui tidak dihitung
    await setup({ status: 'PENDING' });

    const after = await dashboard.getKpis();
    assert.equal(after.totalAnggota.value - before.totalAnggota.value, 2);
  });

  it('ringkasan_laporan_anggota_juga_orang_unik_aktif', async () => {
    const before = await reports.getSummary(RANGE.from, RANGE.to);
    const a = await setup();
    const b = await setup();
    await makeMembership(prisma, a.anggotaUser.id, b.k.id, 'ANGGOTA');
    const after = await reports.getSummary(RANGE.from, RANGE.to);
    assert.equal(after.totalAnggota - before.totalAnggota, 2);
  });
});

describe('A16/UD02: jumlah anggota komunitas di Peringkat = orang unik aktif', () => {
  it('memberCount_peringkat_sama_dengan_daftar_komunitas', async () => {
    const ctx = await setup();
    // pengurus yang juga petugas di komunitas yang sama: satu orang
    const pengurus = await makeUser(prisma);
    await makeMembership(prisma, pengurus.id, ctx.k.id, 'PENGURUS');
    await makeMembership(prisma, pengurus.id, ctx.k.id, 'PETUGAS');
    const gone = await makeUser(prisma);
    const goneM = await makeMembership(prisma, gone.id, ctx.k.id, 'ANGGOTA');
    await prisma.komunitasMembership.update({ where: { id: goneM.id }, data: { status: 'INACTIVE' } });

    const viewer = authUser('viewer', []);
    let entry: { memberCount: number } | undefined;
    for (let page = 1; !entry; page += 1) {
      const res = await leaderboard.getKomunitasBoard(viewer, 100, page);
      entry = res.items.find((i) => i.komunitasId === ctx.k.id);
      if (page * 100 >= res.total) break;
    }
    const listed = await komunitasService.findOne(ctx.k.id);
    assert.equal(entry?.memberCount, 3);
    assert.equal(listed.memberCount, 3);
  });
});

describe('E02: lambang komunitas dari poin, bukan kg', () => {
  it('achievements_mengirim_totalPointsAllTime_jumlah_EARN_semua_keanggotaan', async () => {
    const ctx = await setup();
    const other = await makeUser(prisma);
    const otherM = await makeMembership(prisma, other.id, ctx.k.id, 'ANGGOTA');
    await deposit(ctx, { status: 'SUBMITTED', lines: [{ qty: 500 }] });
    await earn(ctx.anggota.id, 120);
    await earn(otherM.id, 30);
    await earn(otherM.id, -50, 'REDEEM');
    await earn(otherM.id, 7, 'ADJUST');

    const a = await komunitasService.achievements(ctx.k.id);
    assert.equal(a.totalPointsAllTime, 150);

    const viewer = authUser('viewer', []);
    let entry: { totalPoints: number } | undefined;
    for (let page = 1; !entry; page += 1) {
      const res = await leaderboard.getKomunitasBoard(viewer, 100, page);
      entry = res.items.find((i) => i.komunitasId === ctx.k.id);
      if (page * 100 >= res.total) break;
    }
    assert.equal(entry?.totalPoints, a.totalPointsAllTime);
  });
});

describe('E05/UA27: ringkasan bulanan komunitas memakai definisi K6', () => {
  it('monthlySummary_menurut_tanggal_timbang_termasuk_menunggu_tanpa_ditolak', async () => {
    const ctx = await setup();
    const now = new Date();
    const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 10, 12);
    await deposit(ctx, { status: 'VERIFIED', weighedAt: now, lines: [{ qty: 2 }] });
    await deposit(ctx, { status: 'SUBMITTED', weighedAt: null, lines: [{ qty: 1.5 }] });
    await deposit(ctx, { status: 'REJECTED', weighedAt: now, lines: [{ qty: 40 }] });
    await deposit(ctx, { status: 'VERIFIED', weighedAt: lastMonth, lines: [{ qty: 9 }] });

    const s = await komunitasService.monthlySummary(ctx.k.id);
    // Pengurus tahap 4 (keputusan No. 8): angka utama hanya VERIFIED; yang menunggu (SUBMITTED) dipisah di `pending`.
    assert.equal(s.totalWeightKg, 2);
    assert.equal(s.transactionCount, 1);
    assert.equal(s.pending.count, 1);
    assert.equal(s.pending.weightKg, 1.5);
  });
});

describe('UD04: ringkasan pengguna admin membawa status keanggotaan', () => {
  it('keanggotaan_nonaktif_ditandai_status_INACTIVE', async () => {
    const ctx = await setup();
    await prisma.komunitasMembership.update({ where: { id: ctx.anggota.id }, data: { status: 'INACTIVE' } });
    const users = new UsersService(prisma, null as never);
    const summary = await users.getSummary(ctx.anggotaUser.id);
    const m = summary.memberships.find((x) => x.membershipId === ctx.anggota.id);
    assert.equal(m?.status, 'INACTIVE');
  });
});
