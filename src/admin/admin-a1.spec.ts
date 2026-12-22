/**
 * Admin A1 (13 Des 2026): antrean gabungan, tinjau anomali massal, ambang global, laporan (delta), penjualan/olahan,
 * ekspor csv/xlsx/pdf, peta, ringkasan Pasar/Olahan, dan aturan "Admin mengubah data" (alasan wajib + audit byAdmin + notifikasi Pengurus).
 * Berjalan di rumahpilah_test: pnpm test:admin-a1 (lewat pembungkus). Kecamatan acak per jalan; data uji dibersihkan.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { AdminActionQueueService } from '../admin-action-queue/admin-action-queue.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { ANOMALY_RULES_SETTING_KEY, loadGlobalAnomalyRules } from '../komunitas/anomali-rules';
import { AnomaliService } from '../komunitas/anomali.service';
import { ProcessingService } from '../processing/processing.service';
import { ReportsExportService } from '../reports/reports-export.service';
import { ReportsController } from '../reports/reports.controller';
import { ReportsService } from '../reports/reports.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { SalesService } from '../sales/sales.service';
import { EXPORT_MAX_ROWS, limitRows, renderCsv } from '../common/export-file';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';
import { AdminA1Service } from './admin-a1.service';

let prisma: PrismaService;
let queue: AdminActionQueueService;
let a1: AdminA1Service;
let reports: ReportsService;
let exporter: ReportsExportService;
let audit: AuditLogService;
const sfx = randomUUID().slice(0, 8);
const KEC_A = `Admin-A-${sfx}`;
const KEC_B = `Admin-B-${sfx}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
const dayStr = (d: Date) => d.toISOString().slice(0, 10);

type K = { id: string; name: string };
let kA: K;
let kB: K;
const track = {
  users: [] as string[],
  saleIds: [] as string[],
  orderIds: [] as string[],
  productIds: [] as string[],
  procTypes: [] as string[]
};
let superAdmin: ReturnType<typeof authUser>;
let adminA: ReturnType<typeof authUser>;
let adminNoScope: ReturnType<typeof authUser>;
let pengurusA: { user: string; auth: ReturnType<typeof authUser>; membershipId: string };
let petugasA: { user: string; auth: ReturnType<typeof authUser>; membershipId: string };
let anggotaA: { user: string; membershipId: string };
let heavyDepositA: string;
let heavyDepositB: string;
let originalRules: unknown = null;

async function admin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, regionScope: regionScope ?? null } });
  track.users.push(u.id);
  return authUser(u.id, [], role);
}

async function makeApproved(kecamatan: string, extra: { lat?: number; lng?: number } = {}): Promise<K> {
  const k = await makeKomunitas(prisma);
  await prisma.komunitas.update({ where: { id: k.id }, data: { kecamatan, verificationStatus: 'APPROVED', ...extra } });
  return { id: k.id, name: k.name };
}

async function staff(komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') {
  const u = await makeUser(prisma);
  const m = await makeMembership(prisma, u.id, komunitasId, role);
  return { user: u.id, membershipId: m.id, auth: authUser(u.id, [{ membershipId: m.id, komunitasId, role }]) };
}

before(async () => {
  prisma = await createTestPrisma();
  queue = new AdminActionQueueService(prisma);
  a1 = new AdminA1Service(prisma);
  reports = new ReportsService(prisma);
  exporter = new ReportsExportService(reports, prisma);
  audit = new AuditLogService(prisma);
  originalRules = (await prisma.appSetting.findUnique({ where: { key: ANOMALY_RULES_SETTING_KEY } }))?.value ?? null;

  kA = await makeApproved(KEC_A, { lat: -6.9, lng: 107.6 });
  kB = await makeApproved(KEC_B);
  pengurusA = await staff(kA.id, 'PENGURUS');
  petugasA = await staff(kA.id, 'PETUGAS');
  const ang = await staff(kA.id, 'ANGGOTA');
  anggotaA = { user: ang.user, membershipId: ang.membershipId };
  const petugasB = await staff(kB.id, 'PETUGAS');
  const anggotaB = await staff(kB.id, 'ANGGOTA');

  // Setoran berat 80 kg (> 50 = anomali BERAT_TIDAK_LAZIM, TINGGI) SUBMITTED di A dan B, plus satu setoran biasa 3 kg di A (72 jam).
  const heavy = async (k: K, petugas: string, anggota: string) =>
    (
      await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas,
        anggotaMembershipId: anggota,
        lines: [{ catalogItemId: null, qty: 80, unitPrice: 1000 }],
        weighedAt: ago(5 * HOUR)
      })
    ).id;
  heavyDepositA = await heavy(kA, petugasA.membershipId, anggotaA.membershipId);
  heavyDepositB = await heavy(kB, petugasB.membershipId, anggotaB.membershipId);
  const old = await makeDepositWithLines(prisma, {
    komunitasId: kA.id,
    petugasMembershipId: petugasA.membershipId,
    anggotaMembershipId: anggotaA.membershipId,
    lines: [{ catalogItemId: null, qty: 3, unitPrice: 1000 }],
    weighedAt: ago(72 * HOUR)
  });
  await prisma.wasteTransaction.update({ where: { id: old.id }, data: { createdAt: ago(72 * HOUR) } });

  superAdmin = await admin('SUPER_ADMIN');
  adminA = await admin('REGIONAL_ADMIN', KEC_A);
  adminNoScope = await admin('REGIONAL_ADMIN');
});

after(async () => {
  if (!prisma) return;
  // Pulihkan bawaan global anomali.
  if (originalRules === null) await prisma.appSetting.deleteMany({ where: { key: ANOMALY_RULES_SETTING_KEY } });
  else await prisma.appSetting.update({ where: { key: ANOMALY_RULES_SETTING_KEY }, data: { value: originalRules as never } });
  await prisma.sale.deleteMany({ where: { id: { in: track.saleIds } } });
  await prisma.sale.deleteMany({ where: { komunitas: { kecamatan: { in: [KEC_A, KEC_B] } } } });
  await prisma.processingRecord.deleteMany({ where: { komunitas: { kecamatan: { in: [KEC_A, KEC_B] } } } });
  await prisma.processingType.deleteMany({ where: { id: { in: track.procTypes } } });
  await prisma.marketOrder.deleteMany({ where: { id: { in: track.orderIds } } });
  await prisma.marketProduct.deleteMany({ where: { id: { in: track.productIds } } });
  await prisma.auditLog.deleteMany({
    where: { OR: [{ komunitasId: { in: [kA?.id, kB?.id].filter(Boolean) as string[] } }, { actorId: { in: track.users } }] }
  });
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: track.users } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('C1 antrean gabungan', () => {
  it('Admin Wilayah A hanya melihat komunitas A; anomali TINGGI + setoran menunggu + hitungan', async () => {
    const r = await queue.items(adminA.id, { pageSize: 100 });
    assert.ok(r.items.length > 0);
    assert.ok(
      r.items.every((i) => i.komunitasId === kA.id || i.komunitasId === null),
      'tidak ada komunitas B'
    );
    assert.ok(
      r.items.some((i) => i.jenis === 'ANOMALI' && i.kind === 'BERAT_TIDAK_LAZIM' && i.refId === heavyDepositA && i.keparahan === 'TINGGI')
    );
    assert.equal(r.perJenis.SETORAN_MENUNGGU, 2);
    assert.equal(
      r.perJenis.ANOMALI,
      Object.values(r.perKind).reduce((a, b) => a + b, 0)
    );
    assert.equal(r.perKeparahan.TINGGI + r.perKeparahan.SEDANG + r.perKeparahan.RENDAH, r.total);
    const heavy = r.items.find((i) => i.refId === heavyDepositA && i.jenis === 'ANOMALI')!;
    assert.equal(heavy.komunitasName, kA.name);
    assert.ok(heavy.umurJam >= 4 && heavy.umurJam <= 6);
    assert.ok(heavy.ringkasan.length > 0 && heavy.judul === 'Berat tidak lazim');
  });

  it('Super Admin melihat A dan B; filter jenis/keparahan/komunitasId/q', async () => {
    const all = await queue.items(superAdmin.id, { komunitasId: kB.id, pageSize: 100 });
    assert.ok(all.items.length > 0 && all.items.every((i) => i.komunitasId === kB.id));
    const tinggi = await queue.items(superAdmin.id, { keparahan: 'tinggi', komunitasId: kA.id, pageSize: 100 });
    assert.ok(tinggi.items.length >= 1 && tinggi.items.every((i) => i.keparahan === 'TINGGI'));
    const byKind = await queue.items(superAdmin.id, { jenis: 'BERAT_TIDAK_LAZIM', komunitasId: kA.id });
    assert.ok(byKind.items.length === 1 && byKind.items[0].kind === 'BERAT_TIDAK_LAZIM');
    const setoran = await queue.items(superAdmin.id, { jenis: 'SETORAN_MENUNGGU', komunitasId: kA.id, pageSize: 100 });
    assert.equal(setoran.total, 2);
    const q = await queue.items(superAdmin.id, { q: kA.name.toLowerCase(), pageSize: 100 });
    assert.ok(
      q.items.length > 0 &&
        q.items.every(
          (i) =>
            (i.komunitasName ?? '').toLowerCase().includes(kA.name.toLowerCase()) ||
            i.judul.toLowerCase().includes(kA.name.toLowerCase()) ||
            i.ringkasan.toLowerCase().includes(kA.name.toLowerCase())
        )
    );
    await assert.rejects(queue.items(superAdmin.id, { jenis: 'NGAWUR' }), BadRequestException);
    await assert.rejects(queue.items(superAdmin.id, { sort: 'x' }), BadRequestException);
  });

  it('urutan: umur (tertua dulu), keparahan (TINGGI dulu), komunitas; halaman', async () => {
    const byAge = await queue.items(adminA.id, { sort: 'umur', pageSize: 100 });
    for (let i = 1; i < byAge.items.length; i++) assert.ok(byAge.items[i - 1].umurJam >= byAge.items[i].umurJam);
    const bySev = await queue.items(adminA.id, { sort: 'keparahan', pageSize: 100 });
    assert.equal(bySev.items[0].keparahan, 'TINGGI');
    const rank = { TINGGI: 0, SEDANG: 1, RENDAH: 2 } as const;
    for (let i = 1; i < bySev.items.length; i++) assert.ok(rank[bySev.items[i - 1].keparahan] <= rank[bySev.items[i].keparahan]);
    const byName = await queue.items(superAdmin.id, { sort: 'komunitas', pageSize: 100 });
    const names = byName.items.map((i) => i.komunitasName ?? '');
    assert.deepEqual(
      names,
      [...names].sort((a, b) => a.localeCompare(b, 'id'))
    );
    const p1 = await queue.items(adminA.id, { pageSize: 1, page: 1 });
    const p2 = await queue.items(adminA.id, { pageSize: 1, page: 2 });
    assert.equal(p1.items.length, 1);
    assert.notEqual(p1.items[0].id, p2.items[0].id);
    assert.ok(p1.total >= 2);
  });

  it('regionScope: komunitas B ditolak untuk Admin Wilayah A; tanpa wilayah 403', async () => {
    await assert.rejects(queue.items(adminA.id, { komunitasId: kB.id }), ForbiddenException);
    await assert.rejects(queue.items(adminNoScope.id, {}), ForbiddenException);
  });
});

describe('C2 tinjau anomali massal', () => {
  it('DITINJAU: berhasil di wilayah sendiri, butir luar wilayah gagal; audit byAdmin; reviewedByAdmin; batal', async () => {
    const r = await a1.reviewBulk(
      {
        items: [
          { komunitasId: kA.id, kind: 'BERAT_TIDAK_LAZIM', refId: heavyDepositA },
          { komunitasId: kB.id, kind: 'BERAT_TIDAK_LAZIM', refId: heavyDepositB }
        ],
        action: 'DITINJAU'
      },
      adminA
    );
    assert.equal(r.berhasil, 1);
    assert.equal(r.gagal, 1);
    assert.equal(r.hasil.find((h) => h.komunitasId === kB.id)!.ok, false);
    const row = await prisma.anomalyReview.findFirstOrThrow({ where: { komunitasId: kA.id, refId: heavyDepositA } });
    assert.equal(row.reviewedByAdmin, true);
    assert.equal(row.action, 'REVIEWED');
    const logs = await prisma.auditLog.findMany({ where: { komunitasId: kA.id, action: 'ANOMALY_REVIEWED', actorId: adminA.id } });
    assert.equal(logs.length, 1);
    assert.equal((logs[0].diff as { byAdmin?: boolean }).byAdmin, true);
    // Pengurus melihat label: field reviewedByAdmin pada daftar per komunitas.
    const list = await new AnomaliService(prisma).list(kA.id, { status: 'reviewed' });
    const it = list.items.find((x) => x.refId === heavyDepositA)!;
    assert.equal(it.reviewed?.reviewedByAdmin, true);
    // Hilang dari antrean gabungan.
    const q = await queue.items(adminA.id, { jenis: 'BERAT_TIDAK_LAZIM' });
    assert.equal(q.total, 0);
    // Batal.
    const c = await a1.cancelReviewBulk({ items: [{ komunitasId: kA.id, kind: 'BERAT_TIDAK_LAZIM', refId: heavyDepositA }] }, adminA);
    assert.equal(c.berhasil, 1);
    assert.equal(await prisma.anomalyReview.count({ where: { komunitasId: kA.id, refId: heavyDepositA } }), 0);
    assert.equal(await prisma.auditLog.count({ where: { komunitasId: kA.id, action: 'ANOMALY_REVIEW_CLEARED', actorId: adminA.id } }), 1);
    const again = await a1.cancelReviewBulk({ items: [{ komunitasId: kA.id, kind: 'BERAT_TIDAK_LAZIM', refId: heavyDepositA }] }, adminA);
    assert.equal(again.gagal, 1);
  });

  it('DIABAIKAN wajib alasan; LAINNYA wajib teks; audit per butir', async () => {
    const item = { komunitasId: kA.id, kind: 'BERAT_TIDAK_LAZIM', refId: heavyDepositA };
    await assert.rejects(a1.reviewBulk({ items: [item], action: 'DIABAIKAN' }, adminA), BadRequestException);
    const noText = await a1.reviewBulk({ items: [item], action: 'DIABAIKAN', reason: 'LAINNYA' }, adminA);
    assert.equal(noText.gagal, 1);
    const ok = await a1.reviewBulk({ items: [item], action: 'DIABAIKAN', reason: 'DATA_BENAR' }, adminA);
    assert.equal(ok.berhasil, 1);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { komunitasId: kA.id, action: 'ANOMALY_DISMISSED', actorId: adminA.id } });
    assert.equal((log.diff as { reason?: string; byAdmin?: boolean }).reason, 'DATA_BENAR');
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    await a1.cancelReviewBulk({ items: [item] }, adminA);
  });
});

describe('C3 ambang anomali global dan timpaan komunitas', () => {
  it('bawaan global dipakai; Pengurus menimpa; Admin Wilayah tidak boleh ubah; validasi', async () => {
    const before = await a1.getRules(superAdmin);
    assert.ok(before.rules.pendingDays >= 1);
    await assert.rejects(a1.putRules({ pendingDays: 5 }, adminA), ForbiddenException);
    await assert.rejects(a1.putRules({ pendingDays: 0 }, superAdmin), BadRequestException);
    await assert.rejects(a1.putRules({ unusualWeightKg: 'abc' }, superAdmin), BadRequestException);
    await assert.rejects(a1.putRules({ bukanKunci: 1 } as never, superAdmin), BadRequestException);
    try {
      const res = await a1.putRules({ pendingDays: 7, unusualWeightKg: 80 }, superAdmin);
      assert.equal(res.rules.pendingDays, 7);
      assert.equal((await loadGlobalAnomalyRules(prisma)).unusualWeightKg, 80);
      assert.equal((await prisma.auditLog.count({ where: { action: 'ANOMALY_RULES_UPDATED', actorId: superAdmin.id } })) >= 1, true);
      // Komunitas A tanpa timpaan memakai bawaan global; berat 80 kg tidak lagi > 80 sehingga bukan anomali.
      const svc = new AnomaliService(prisma);
      const l1 = await svc.list(kA.id, {});
      assert.equal(l1.thresholds.pendingDays, 7);
      assert.equal(l1.thresholds.unusualWeightKg, 80);
      assert.deepEqual(l1.thresholds.overridden, []);
      assert.equal(
        l1.items.some((i) => i.kind === 'BERAT_TIDAK_LAZIM'),
        false
      );
      // Timpaan komunitas B (kunci tercatat): nilai kolom dipakai, bawaan global diabaikan untuk kunci itu.
      await prisma.komunitas.update({ where: { id: kB.id }, data: { unusualWeightKg: 20, anomalyOverrideKeys: ['unusualWeightKg'] } });
      const l2 = await svc.list(kB.id, {});
      assert.equal(l2.thresholds.unusualWeightKg, 20);
      assert.deepEqual(l2.thresholds.overridden, ['unusualWeightKg']);
      assert.equal(l2.thresholds.pendingDays, 7);
      assert.equal(
        l2.items.some((i) => i.kind === 'BERAT_TIDAK_LAZIM'),
        true
      );
    } finally {
      if (originalRules === null) await prisma.appSetting.deleteMany({ where: { key: ANOMALY_RULES_SETTING_KEY } });
      else await prisma.appSetting.update({ where: { key: ANOMALY_RULES_SETTING_KEY }, data: { value: originalRules as never } });
      await prisma.komunitas.update({ where: { id: kB.id }, data: { unusualWeightKg: 50, anomalyOverrideKeys: [] } });
    }
  });
});

describe('C4 laporan: by-komunitas, delta, komunitasId, dashboard rentang', () => {
  let kC: K;
  let period: { from: string; to: string };
  before(async () => {
    kC = await makeApproved(KEC_A);
    const pet = await staff(kC.id, 'PETUGAS');
    const ang = await staff(kC.id, 'ANGGOTA');
    const mk = (qty: number, weighedAt: Date) =>
      makeDepositWithLines(prisma, {
        komunitasId: kC.id,
        petugasMembershipId: pet.membershipId,
        anggotaMembershipId: ang.membershipId,
        lines: [{ catalogItemId: null, qty, unitPrice: 1000 }],
        weighedAt,
        status: 'VERIFIED'
      });
    await mk(4, ago(2 * DAY)); // periode sekarang
    await mk(2, ago(12 * DAY)); // periode sebelumnya (rentang 10 hari)
    period = { from: dayStr(ago(9 * DAY)), to: dayStr(new Date()) };
  });

  it('by-komunitas: berat, setoran, anggota, delta terhadap periode lalu', async () => {
    const r = await reports.getByKomunitas(period.from, period.to, adminA.id);
    const row = r.items.find((i) => i.komunitasId === kC.id)!;
    assert.equal(row.beratKg, 4);
    assert.equal(row.setoran, 1);
    assert.equal(row.anggota, 1);
    assert.equal(row.anggotaBersetor, 1);
    assert.equal(row.previous.beratKg, 2);
    assert.deepEqual(row.delta.beratKg, { abs: 2, percent: 100 });
    assert.equal(typeof row.rpBelumDiselesaikan, 'number');
    assert.equal(typeof row.poin, 'number');
    // Admin Wilayah A tidak melihat B.
    assert.ok(!r.items.some((i) => i.komunitasId === kB.id));
    const sup = await reports.getByKomunitas(period.from, period.to, superAdmin.id);
    assert.ok(sup.items.some((i) => i.komunitasId === kB.id));
  });

  it('summary/by-waste-type/trend: komunitasId dan compare=prev', async () => {
    const s = await reports.getSummary(period.from, `${period.to}T23:59:59.999Z`, adminA.id, { komunitasId: kC.id, compare: 'prev' });
    assert.equal(s.totalWeightKg, 4);
    assert.equal(s.previous!.totalWeightKg, 2);
    assert.deepEqual(s.delta!.totalWeightKg, { abs: 2, percent: 100 });
    const plain = await reports.getSummary(period.from, `${period.to}T23:59:59.999Z`, adminA.id, { komunitasId: kC.id });
    assert.equal('previous' in plain, false);
    await assert.rejects(reports.getSummary(undefined, undefined, adminA.id, { komunitasId: kB.id }), ForbiddenException);
    await assert.rejects(reports.getSummary(undefined, undefined, adminA.id, { compare: 'x' }), BadRequestException);
    const wt = (await reports.getByWasteType(period.from, `${period.to}T23:59:59.999Z`, adminA.id, {
      komunitasId: kC.id,
      compare: 'prev'
    })) as unknown as {
      wasteType: string;
      totalWeightKg: number;
      previousWeightKg: number;
      deltaKg: number;
    }[];
    const plastik = wt.find((w) => w.wasteType === 'PLASTIK')!;
    assert.equal(plastik.totalWeightKg, 4);
    assert.equal(plastik.previousWeightKg, 2);
    assert.equal(plastik.deltaKg, 2);
    const t = await reports.getTrendCompare('month', 2, adminA.id, { komunitasId: kC.id });
    assert.ok(Array.isArray(t.current) && Array.isArray(t.previous));
    const t0 = await reports.getTrend('month', 2, adminA.id, { komunitasId: kC.id });
    assert.ok(Array.isArray(t0));
  });

  it('dashboard: dateFrom/dateTo membatasi kpis, top-komunitas, jenis, aktivitas', async () => {
    const dash = new DashboardService(prisma);
    const range = { dateFrom: period.from, dateTo: period.to };
    const kpi = await dash.getKpis(adminA.id, range);
    // Wilayah A: kC (1 setoran 4 kg di rentang) + kA (setoran 80 kg SUBMITTED dan 3 kg lama di luar rentang... 80 kg 5 jam lalu ikut).
    assert.ok(kpi.totalWasteWeightKgThisMonth.value >= 4);
    assert.ok(kpi.periode && kpi.periode.dateFrom.startsWith(period.from));
    const kpiNoRange = await dash.getKpis(adminA.id);
    assert.equal('periode' in kpiNoRange, false);
    const narrow = await dash.getTopKomunitas(adminA.id, { dateFrom: dayStr(ago(30 * DAY)), dateTo: dayStr(ago(20 * DAY)) });
    assert.ok(narrow.every((k) => k.totalWeightKg === 0));
    const top = await dash.getTopKomunitas(adminA.id, range);
    assert.equal(top.find((k) => k.id === kC.id)!.totalWeightKg, 4);
    const types = await dash.getWasteTypeBreakdown(adminA.id, { dateFrom: dayStr(ago(30 * DAY)), dateTo: dayStr(ago(20 * DAY)) });
    assert.equal(types.length, 0);
    const recent = await dash.getRecentActivity(adminA.id, { dateFrom: dayStr(ago(30 * DAY)), dateTo: dayStr(ago(20 * DAY)) });
    assert.equal(recent.length, 0);
    const trend = await dash.getWasteTrend(adminA.id, range);
    assert.ok(trend.reduce((s, x) => s + x.totalWeightKg, 0) >= 4);
  });
});

describe('C5 penjualan dan olahan lintas komunitas', () => {
  let kS1: K;
  let kS2: K;
  before(async () => {
    kS1 = await makeApproved(KEC_A);
    kS2 = await makeApproved(KEC_B);
    const owner = await staff(kS1.id, 'PENGURUS');
    const owner2 = await staff(kS2.id, 'PENGURUS');
    const item1 = await makeCatalogItem(prisma, { komunitasId: kS1.id, currentPrice: 1000 });
    const mkSale = async (
      k: K,
      user: string,
      itemId: string,
      sku: string,
      kg: number,
      value: number,
      status: 'ACTIVE' | 'CANCELLED' = 'ACTIVE'
    ) => {
      const s = await prisma.sale.create({
        data: {
          komunitasId: k.id,
          channel: 'PENGEPUL',
          buyerName: 'Pengepul uji',
          soldAt: new Date(`${dayStr(ago(1 * DAY))}T00:00:00.000Z`),
          totalValue: value,
          status,
          createdById: user,
          lines: { create: [{ wasteCatalogItemId: itemId, sku, name: `Jenis ${sku}`, quantityKg: kg, pricePerKg: value / kg, value }] }
        }
      });
      track.saleIds.push(s.id);
      return s.id;
    };
    await mkSale(kS1, owner.user, item1.id, 'AAA', 10, 10000);
    await mkSale(kS1, owner.user, item1.id, 'AAA', 5, 5000);
    await mkSale(kS1, owner.user, item1.id, 'AAA', 99, 99000, 'CANCELLED');
    const item2 = await makeCatalogItem(prisma, { komunitasId: kS2.id, currentPrice: 1000 });
    await mkSale(kS2, owner2.user, item2.id, 'BBB', 7, 7000);
    // Olahan.
    const typ = async (k: K, name: string) => {
      const t = await prisma.processingType.create({ data: { komunitasId: k.id, name } });
      track.procTypes.push(t.id);
      return t.id;
    };
    const tp1 = await typ(kS1, `Kompos ${sfx}`);
    const tp2 = await typ(kS2, `Kompos ${sfx}`);
    const rec = (k: K, typeId: string, membershipId: string, userId: string, qty: number, deleted = false) =>
      prisma.processingRecord.create({
        data: {
          komunitasId: k.id,
          typeId,
          quantityKg: qty,
          recordedOn: new Date(`${dayStr(ago(1 * DAY))}T00:00:00.000Z`),
          recordedByMembershipId: membershipId,
          createdById: userId,
          ...(deleted ? { deletedAt: new Date() } : {})
        }
      });
    await rec(kS1, tp1, owner.membershipId, owner.user, 12);
    await rec(kS1, tp1, owner.membershipId, owner.user, 3);
    await rec(kS1, tp1, owner.membershipId, owner.user, 50, true);
    await rec(kS2, tp2, owner2.membershipId, owner2.user, 8);
  });

  it('penjualan: hanya ACTIVE; per jenis, komunitas, periode; regionScope', async () => {
    const from = dayStr(ago(3 * DAY));
    const to = dayStr(new Date());
    const r = await reports.getSales(from, to, adminA.id, { komunitasId: kS1.id });
    assert.equal(r.total.penjualan, 2);
    assert.equal(r.total.kg, 15);
    assert.equal(r.total.nilai, 15000);
    assert.equal(r.perJenis.length, 1);
    assert.deepEqual({ sku: r.perJenis[0].sku, kg: r.perJenis[0].kg }, { sku: 'AAA', kg: 15 });
    assert.equal(r.perKomunitas.length, 1);
    assert.equal(r.perPeriode.length, 1);
    const sup = await reports.getSales(from, to, superAdmin.id);
    assert.ok(sup.perKomunitas.some((k) => k.komunitasId === kS2.id));
    const wil = await reports.getSales(from, to, adminA.id);
    assert.ok(!wil.perKomunitas.some((k) => k.komunitasId === kS2.id));
    await assert.rejects(reports.getSales(from, to, adminA.id, { komunitasId: kS2.id }), ForbiddenException);
  });

  it('olahan: tanpa catatan terhapus; per jenis dan komunitas', async () => {
    const from = dayStr(ago(3 * DAY));
    const to = dayStr(new Date());
    const r = await reports.getProcessing(from, to, superAdmin.id);
    const k1 = r.perKomunitas.find((k) => k.komunitasId === kS1.id)!;
    assert.deepEqual({ kg: k1.kg, catatan: k1.catatan }, { kg: 15, catatan: 2 });
    const jenis = r.perJenis.find((j) => j.name === `Kompos ${sfx}`)!;
    assert.equal(jenis.kg, 23); // 15 + 8 lintas komunitas
    const wil = await reports.getProcessing(from, to, adminA.id);
    assert.equal(wil.perJenis.find((j) => j.name === `Kompos ${sfx}`)!.kg, 15);
  });
});

describe('C6 ekspor csv/xlsx/pdf', () => {
  const range = () => ({ dateFrom: dayStr(ago(10 * DAY)), dateTo: dayStr(new Date()) });

  it('semua bagian x semua format: header, magic bytes, nama berkas', async () => {
    const bagian = ['lengkap', 'ringkasan', 'per-komunitas', 'per-jenis', 'penjualan', 'olahan'] as const;
    for (const b of bagian) {
      const csv = await exporter.export({ format: 'csv', bagian: b, ...range() }, adminA);
      assert.equal(csv.contentType, 'text/csv; charset=utf-8');
      assert.equal(csv.buffer[0], 0xef); // BOM UTF-8
      assert.equal(csv.buffer[1], 0xbb);
      assert.match(csv.filename, new RegExp(`^laporan-${b}-\\d{4}-\\d{2}-\\d{2}_sd_\\d{4}-\\d{2}-\\d{2}\\.csv$`));
      const xlsx = await exporter.export({ format: 'xlsx', bagian: b, ...range() }, adminA);
      assert.equal(xlsx.buffer.subarray(0, 2).toString('latin1'), 'PK');
      assert.match(xlsx.contentType, /spreadsheetml/);
      assert.ok(xlsx.filename.endsWith('.xlsx'));
      const pdf = await exporter.export({ format: 'pdf', bagian: b, ...range() }, adminA);
      assert.equal(pdf.buffer.subarray(0, 5).toString('latin1'), '%PDF-');
      assert.equal(pdf.contentType, 'application/pdf');
      assert.equal(pdf.truncated, false);
    }
    await assert.rejects(exporter.export({ format: 'doc', bagian: 'ringkasan' }, adminA), BadRequestException);
    await assert.rejects(exporter.export({ format: 'csv', bagian: 'nama' }, adminA), BadRequestException);
    await assert.rejects(exporter.export({ format: 'csv', bagian: 'ringkasan', komunitasId: kB.id }, adminA), ForbiddenException);
  });

  it('laporan lengkap: hanya komunitas di wilayah admin, dengan asal data; komunitas luar wilayah 403', async () => {
    const f = await exporter.export({ format: 'csv', bagian: 'lengkap', ...range() }, adminA);
    const text = f.buffer.toString('utf8');
    assert.ok(text.includes(kA.name));
    assert.ok(!text.includes(kB.name));
    assert.match(text.split('\r\n')[0], /Periode mulai,Periode selesai,Cakupan$/);
    assert.match(text, /Semua komunitas di Kec\. /);
    for (const format of ['csv', 'pdf', 'xlsx'])
      await assert.rejects(exporter.export({ format, bagian: 'lengkap', komunitasId: kB.id, ...range() }, adminA), ForbiddenException);
  });

  it('CSV per-komunitas memuat baris komunitas wilayah dan angka', async () => {
    const f = await exporter.export({ format: 'csv', bagian: 'per-komunitas', ...range() }, adminA);
    const text = f.buffer.toString('utf8');
    assert.match(text.split('\r\n')[0], /Komunitas,Kecamatan,Berat \(kg\)/);
    assert.ok(text.includes(kA.name));
    assert.ok(!text.includes(kB.name));
  });

  it('batas 10.000 baris dan header X-Export-Truncated lewat controller', async () => {
    const big = limitRows(Array.from({ length: EXPORT_MAX_ROWS + 5 }, (_, i) => ({ a: i })));
    assert.equal(big.truncated, true);
    assert.equal(big.rows.length, EXPORT_MAX_ROWS);
    assert.equal(limitRows([1, 2, 3]).truncated, false);
    const csv = renderCsv({ title: 't', columns: [{ key: 'a', header: 'A' }], rows: big.rows })
      .toString('utf8')
      .trim()
      .split('\r\n');
    assert.equal(csv.length, EXPORT_MAX_ROWS + 1);
    // Controller: header ditulis.
    const headers: Record<string, string> = {};
    let sent: Buffer | null = null;
    const res = { setHeader: (k: string, v: string) => (headers[k] = v), send: (b: Buffer) => (sent = b) };
    const ctrl = new ReportsController(reports, exporter);
    await ctrl.export('xlsx', 'ringkasan', range().dateFrom, range().dateTo, undefined, undefined, adminA, res as never);
    assert.equal(headers['X-Export-Truncated'], 'false');
    assert.match(headers['Content-Disposition'], /attachment; filename="laporan-ringkasan-.*\.xlsx"/);
    assert.ok(headers['Access-Control-Expose-Headers'].includes('X-Export-Truncated'));
    assert.equal((sent as unknown as Buffer).subarray(0, 2).toString('latin1'), 'PK');
  });

  it('jejak audit: xlsx dan pdf (admin), pagar wilayah, audit ekspor', async () => {
    await prisma.auditLog.create({
      data: { actorId: pengurusA.user, action: 'UJI_A1', entityType: 'Uji', entityId: sfx, komunitasId: kA.id, diff: { x: 1 } }
    });
    const x = await audit.exportFile({ komunitasId: kA.id }, adminA, 'xlsx');
    assert.equal(x.buffer.subarray(0, 2).toString('latin1'), 'PK');
    assert.ok(x.count >= 1);
    assert.equal(x.truncated, false);
    assert.match(x.filename, /^jejak-audit-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const p = await audit.exportFile({ komunitasId: kA.id }, adminA, 'pdf');
    assert.equal(p.buffer.subarray(0, 5).toString('latin1'), '%PDF-');
    await assert.rejects(audit.exportFile({ komunitasId: kB.id }, adminA, 'pdf'), ForbiddenException);
    const csv = await audit.exportCsv({ komunitasId: kA.id }, adminA);
    assert.ok(csv.csv.startsWith('﻿'));
    const logged = await prisma.auditLog.findFirstOrThrow({
      where: { actorId: adminA.id, action: 'AUDIT_LOGS_EXPORTED' },
      orderBy: { createdAt: 'asc' }
    });
    assert.equal((logged.diff as { format?: string }).format, 'xlsx');
  });
});

describe('C7 peta komunitas', () => {
  it('titik berkoordinat dan daftar tanpa koordinat; wilayah dipagari', async () => {
    const r = await a1.komunitasMap(adminA);
    const a = r.items.find((i) => i.id === kA.id)!;
    assert.deepEqual({ lat: a.lat, lng: a.lng, status: a.status }, { lat: -6.9, lng: 107.6, status: 'APPROVED' });
    assert.ok(a.kgPeriode >= 80);
    assert.ok(['RENDAH', 'SEDANG', 'TINGGI'].includes(a.tier));
    assert.equal(a.anggota, 1);
    assert.equal(a.perluPerhatian, true, 'setoran menunggu > 48 jam');
    assert.ok(r.tanpaKoordinat.every((k) => k.id !== kA.id));
    assert.ok(r.tanpaKoordinat.length >= 1, 'komunitas tanpa koordinat di wilayah A');
    assert.ok(![...r.items, ...r.tanpaKoordinat].some((k) => k.id === kB.id));
    const sup = await a1.komunitasMap(superAdmin);
    assert.ok([...sup.items, ...sup.tanpaKoordinat].some((k) => k.id === kB.id));
    await assert.rejects(a1.komunitasMap(adminNoScope), ForbiddenException);
  });
});

describe('C9 ringkasan Pasar dan Olahan', () => {
  it('pasar: pesanan menunggu dan pendapatan bulan ini; olahan: kg per jenis bulan ini', async () => {
    const k = await makeApproved(KEC_B);
    const owner = await staff(k.id, 'PENGURUS');
    const buyer = await staff(k.id, 'ANGGOTA');
    const product = await prisma.marketProduct.create({
      data: { komunitasId: k.id, name: 'Produk uji', unit: 'pcs', price: 1000, stock: 5, status: 'ACTIVE' }
    });
    track.productIds.push(product.id);
    const order = async (status: 'PENDING' | 'COMPLETED', amount: number) => {
      const o = await prisma.marketOrder.create({
        data: {
          komunitasId: k.id,
          orderNumber: `PSN-${randomUUID().slice(0, 6)}`,
          buyerMembershipId: buyer.membershipId,
          buyerName: 'Pembeli uji',
          status,
          idempotencyKey: randomUUID(),
          totalAmount: amount,
          ...(status === 'COMPLETED' ? { completedAt: new Date() } : {})
        }
      });
      track.orderIds.push(o.id);
    };
    await order('PENDING', 1000);
    await order('COMPLETED', 5000);
    const before = await a1.marketSummary(adminA);
    const withB = await a1.marketSummary(superAdmin);
    assert.ok(withB.pesananMenunggu >= 1 && withB.pendapatanBulanIni >= 5000 && withB.produkAktif >= 1);
    assert.ok(withB.pesananMenunggu > before.pesananMenunggu, 'wilayah B tidak dihitung Admin Wilayah A');
    assert.match(withB.bulan, /^\d{4}-\d{2}$/);
    // Olahan bulan ini (tanggal hari ini).
    const typ = await prisma.processingType.create({ data: { komunitasId: k.id, name: `Eco ${sfx}` } });
    track.procTypes.push(typ.id);
    await prisma.processingRecord.create({
      data: {
        komunitasId: k.id,
        typeId: typ.id,
        quantityKg: 6.5,
        recordedOn: new Date(`${dayStr(new Date())}T00:00:00.000Z`),
        recordedByMembershipId: owner.membershipId,
        createdById: owner.user
      }
    });
    const p = await a1.processingSummary(superAdmin);
    assert.equal(p.perJenis.find((x) => x.name === `Eco ${sfx}`)?.kg, 6.5);
    assert.ok(p.totalKg >= 6.5 && p.jumlahCatatan >= 1);
    const pa = await a1.processingSummary(adminA);
    assert.ok(!pa.perJenis.some((x) => x.name === `Eco ${sfx}`));
  });
});

describe('C8 Admin mengubah data: alasan wajib, audit byAdmin, notifikasi Pengurus', () => {
  const notifFor = (userId: string) => prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });

  it('hapus setoran: Admin wajib alasan 5..300; audit byAdmin; Pengurus dinotifikasi; non-Admin tidak berubah', async () => {
    const { service } = buildWasteService(prisma);
    const mk = () =>
      makeDepositWithLines(prisma, {
        komunitasId: kA.id,
        petugasMembershipId: petugasA.membershipId,
        anggotaMembershipId: anggotaA.membershipId,
        lines: [{ catalogItemId: null, qty: 2, unitPrice: 1000 }],
        weighedAt: ago(1 * HOUR)
      });
    const d1 = await mk();
    await assert.rejects(service.remove(d1.id, adminA, undefined), BadRequestException);
    await assert.rejects(service.remove(d1.id, adminA, 'abc'), BadRequestException);
    await assert.rejects(service.remove(d1.id, adminA, 'x'.repeat(301)), BadRequestException);
    const notifBefore = (await notifFor(pengurusA.user)).length;
    await service.remove(d1.id, adminA, 'Salah timbang berat');
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: d1.id, action: 'WASTE_TRANSACTION_DELETED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((log.diff as { reason?: string }).reason, 'Salah timbang berat');
    const notifs = await notifFor(pengurusA.user);
    assert.equal(notifs.length, notifBefore + 1);
    assert.match(notifs[0].body, /^Admin .+ mengubah penghapusan setoran .+: Salah timbang berat$/);
    assert.equal((notifs[0].metadata as { byAdmin?: boolean }).byAdmin, true);

    // Non-Admin (Petugas): alasan tetap opsional, tidak ada byAdmin, tidak ada notifikasi Pengurus.
    const d2 = await mk();
    const n2 = (await notifFor(pengurusA.user)).length;
    await service.remove(d2.id, petugasA.auth, undefined);
    const log2 = await prisma.auditLog.findFirstOrThrow({ where: { entityId: d2.id, action: 'WASTE_TRANSACTION_DELETED' } });
    assert.equal('byAdmin' in (log2.diff as object), false);
    assert.equal((await notifFor(pengurusA.user)).length, n2);
  });

  it('koreksi dan tolak setoran: Admin wajib alasan; audit byAdmin; notifikasi', async () => {
    const { service } = buildWasteService(prisma);
    const d = await makeDepositWithLines(prisma, {
      komunitasId: kA.id,
      petugasMembershipId: petugasA.membershipId,
      anggotaMembershipId: anggotaA.membershipId,
      lines: [{ catalogItemId: null, qty: 2, unitPrice: 1000 }],
      weighedAt: ago(1 * HOUR)
    });
    const lines = [{ material: 'Bahan uji', wasteType: 'PLASTIK', qty: 3, uom: 'KG', unitPrice: 1000, direction: 'OUTPUT' }];
    const dto = { totalWeightKg: 3, lines } as never;
    await assert.rejects(service.correctByStaff(d.id, dto, adminA), BadRequestException);
    const n = (await notifFor(pengurusA.user)).length;
    await service.correctByStaff(d.id, { ...(dto as object), reason: 'Koreksi berat timbangan' } as never, adminA);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: d.id, action: 'WASTE_TRANSACTION_CORRECTED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((log.diff as { reason?: string }).reason, 'Koreksi berat timbangan');
    assert.equal((await notifFor(pengurusA.user)).length, n + 1);

    // Penolakan: alasan lama wajib (non-kosong), Admin minimal 5.
    const d2 = await makeDepositWithLines(prisma, {
      komunitasId: kA.id,
      petugasMembershipId: petugasA.membershipId,
      anggotaMembershipId: anggotaA.membershipId,
      lines: [{ catalogItemId: null, qty: 1, unitPrice: 1000 }],
      weighedAt: ago(1 * HOUR)
    });
    await assert.rejects(service.updateStatus(d2.id, 'REJECTED', adminA, 'no'), BadRequestException);
    await service.updateStatus(d2.id, 'REJECTED', adminA, 'Data tidak valid');
    const rej = await prisma.auditLog.findFirstOrThrow({ where: { entityId: d2.id, action: 'WASTE_TRANSACTION_STATUS_CHANGED' } });
    assert.equal((rej.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((await notifFor(pengurusA.user)).length, n + 2);
  });

  it('batal penjualan: audit byAdmin + notifikasi untuk Admin; Pengurus sendiri tanpa byAdmin dan tanpa notifikasi', async () => {
    const item = await makeCatalogItem(prisma, { komunitasId: kA.id, currentPrice: 1000 });
    const sale = async () => {
      const s = await prisma.sale.create({
        data: {
          komunitasId: kA.id,
          channel: 'PENGEPUL',
          buyerName: 'Pengepul uji',
          soldAt: new Date(`${dayStr(new Date())}T00:00:00.000Z`),
          totalValue: 1000,
          createdById: pengurusA.user,
          lines: { create: [{ wasteCatalogItemId: item.id, sku: 'S', name: 'S', quantityKg: 1, pricePerKg: 1000, value: 1000 }] }
        }
      });
      track.saleIds.push(s.id);
      return s.id;
    };
    const sales = new SalesService(prisma);
    const s1 = await sale();
    await assert.rejects(sales.cancel(kA.id, s1, 'abc', adminA), BadRequestException);
    const n = (await notifFor(pengurusA.user)).length;
    await sales.cancel(kA.id, s1, 'Salah catat pembeli', adminA);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: s1, action: 'SALE_CANCELLED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((await notifFor(pengurusA.user)).length, n + 1);
    const s2 = await sale();
    await sales.cancel(kA.id, s2, 'Pembeli batal beli', pengurusA.auth);
    const log2 = await prisma.auditLog.findFirstOrThrow({ where: { entityId: s2, action: 'SALE_CANCELLED' } });
    assert.equal('byAdmin' in (log2.diff as object), false);
    assert.equal((await notifFor(pengurusA.user)).length, n + 1);
  });

  it('koreksi dan hapus olahan: audit byAdmin + notifikasi Pengurus', async () => {
    const proc = new ProcessingService(prisma);
    const typ = await prisma.processingType.create({ data: { komunitasId: kA.id, name: `Olah ${sfx}` } });
    track.procTypes.push(typ.id);
    const rec = await prisma.processingRecord.create({
      data: {
        komunitasId: kA.id,
        typeId: typ.id,
        quantityKg: 4,
        recordedOn: new Date(`${dayStr(new Date())}T00:00:00.000Z`),
        recordedByMembershipId: petugasA.membershipId,
        createdById: petugasA.user
      }
    });
    const n = (await notifFor(pengurusA.user)).length;
    await assert.rejects(proc.correctRecord(kA.id, rec.id, { quantityKg: 5, reason: 'abc' } as never, adminA), BadRequestException);
    await proc.correctRecord(kA.id, rec.id, { quantityKg: 5, reason: 'Timbang ulang olahan' } as never, adminA);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: rec.id, action: 'PROCESSING_RECORD_CORRECTED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((await notifFor(pengurusA.user)).length, n + 1);
    await proc.removeRecord(kA.id, rec.id, adminA, 'Catatan ganda dihapus');
    const del = await prisma.auditLog.findFirstOrThrow({ where: { entityId: rec.id, action: 'PROCESSING_RECORD_DELETED' } });
    assert.equal((del.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((await notifFor(pengurusA.user)).length, n + 2);
  });
});
