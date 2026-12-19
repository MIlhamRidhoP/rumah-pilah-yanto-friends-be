/**
 * Admin A3 (13 Des 2026): bug ekspor PDF (sendExportFile), ekspor setoran csv/xlsx/pdf, verifikasi massal/tunggal Admin (pemisahan tugas),
 * pengingat 24 jam, filter umur/lapor mandiri, 409 nilai katalog (rupiah+poin), batas mundur/jendela koreksi Admin, katalog (alasan Admin,
 * bandingkan harga, impor CSV), peringkat (periode/cari/urut poin), aturan poin (Super Admin), dan konsistensi alasan Admin
 * (batal Setoran Bank, setujui/tolak pengajuan koreksi). Berjalan di rumahpilah_test: pnpm test:admin-a3 (lewat pembungkus).
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, HttpException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { AuditLogService } from '../audit-log/audit-log.service';
import { CashSettlementsService } from '../cash-settlements/cash-settlements.service';
import { CorrectionRequestsService } from '../correction-requests/correction-requests.service';
import { EXPORT_FORMATS, sendExportFile, renderExport } from '../common/export-file';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { ReportsExportService, REPORT_EXPORT_BAGIAN } from '../reports/reports-export.service';
import { ReportsService } from '../reports/reports.service';
import { WasteCatalogAdminService, parseCsv } from '../waste-catalog/waste-catalog-admin.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { WasteTransactionsAdminService } from '../waste-transactions/waste-transactions-admin.service';
import { WasteTransactionsRingkasanService } from '../waste-transactions/waste-transactions-ringkasan.service';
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

let prisma: PrismaService;
const sfx = randomUUID().slice(0, 8);
const KEC = `A3-${sfx}`;
const KEC_OTHER = `A3x-${sfx}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);

type Auth = ReturnType<typeof authUser>;
const track = { users: [] as string[], komunitas: [] as string[], refItems: [] as string[] };
let superAdmin: Auth;
let adminA: Auth; // Admin Wilayah KEC
let adminOther: Auth; // Admin Wilayah KEC_OTHER
let kA: { id: string; name: string };
let kB: { id: string; name: string }; // komunitas lain (KEC), rewardDisplay RUPIAH
let kC: { id: string; name: string }; // KEC_OTHER
let pengurusA: { user: string; auth: Auth; membershipId: string };
let petugasA: { user: string; auth: Auth; membershipId: string };
let anggotaA: { user: string; membershipId: string };
let waste: ReturnType<typeof buildWasteService>;
let ringkasan: WasteTransactionsRingkasanService;
let wasteAdmin: WasteTransactionsAdminService;

async function admin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, regionScope: regionScope ?? null } });
  track.users.push(u.id);
  return authUser(u.id, [], role);
}
async function approved(kecamatan: string, rewardDisplay: 'POINTS' | 'RUPIAH' | 'BOTH' = 'BOTH') {
  const k = await makeKomunitas(prisma, 7, rewardDisplay);
  await prisma.komunitas.update({ where: { id: k.id }, data: { kecamatan, verificationStatus: 'APPROVED' } });
  track.komunitas.push(k.id);
  return { id: k.id, name: k.name };
}
async function staff(komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') {
  const u = await makeUser(prisma);
  const m = await makeMembership(prisma, u.id, komunitasId, role);
  return { user: u.id, membershipId: m.id, auth: authUser(u.id, [{ membershipId: m.id, komunitasId, role }]) };
}
const notifFor = (userId: string) => prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });
const deposit = (komunitasId: string, ownerMembershipId: string | null, extra: Partial<Parameters<typeof makeDepositWithLines>[1]> = {}) =>
  makeDepositWithLines(prisma, {
    komunitasId,
    petugasMembershipId: petugasA.membershipId,
    anggotaMembershipId: ownerMembershipId,
    lines: [{ catalogItemId: null, qty: 2, unitPrice: 1000 }],
    weighedAt: ago(2 * HOUR),
    ...extra
  });

before(async () => {
  prisma = await createTestPrisma();
  waste = buildWasteService(prisma);
  ringkasan = new WasteTransactionsRingkasanService(prisma);
  wasteAdmin = new WasteTransactionsAdminService(prisma, waste.service);
  kA = await approved(KEC);
  kB = await approved(KEC, 'RUPIAH');
  kC = await approved(KEC_OTHER);
  pengurusA = await staff(kA.id, 'PENGURUS');
  petugasA = await staff(kA.id, 'PETUGAS');
  const ang = await staff(kA.id, 'ANGGOTA');
  anggotaA = { user: ang.user, membershipId: ang.membershipId };
  superAdmin = await admin('SUPER_ADMIN');
  adminA = await admin('REGIONAL_ADMIN', KEC);
  adminOther = await admin('REGIONAL_ADMIN', KEC_OTHER);
});

after(async () => {
  if (!prisma) return;
  await prisma.wasteCatalogItem.deleteMany({ where: { OR: [{ id: { in: track.refItems } }, { sku: { startsWith: `A3I-${sfx}` } }] } });
  await prisma.cashSettlement.deleteMany({ where: { komunitasId: { in: track.komunitas } } });
  await prisma.wasteTransactionCorrectionRequest.deleteMany({ where: { komunitasId: { in: track.komunitas } } });
  await prisma.pointsLedgerEntry.deleteMany({ where: { membership: { komunitasId: { in: track.komunitas } } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ komunitasId: { in: track.komunitas } }, { actorId: { in: track.users } }] } });
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: track.users } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('Bug ekspor PDF: sendExportFile', () => {
  const fakeRes = () => {
    const h: Record<string, string> = {};
    let body: unknown;
    return { h, setHeader: (k: string, v: string) => void (h[k] = v), send: (b: unknown) => void (body = b), body: () => body };
  };
  it('PDF: tanpa Content-Disposition (pemicu net::ERR_FAILED), nama berkas di X-Export-Filename, header diekspos', async () => {
    const buffer = await renderExport('pdf', { title: 'Uji', columns: [{ key: 'a', header: 'A' }], rows: [{ a: 'x' }] });
    const res = fakeRes();
    sendExportFile(res, { buffer, filename: 'uji-2026-12-01.pdf', contentType: 'application/pdf', count: 1, truncated: false });
    assert.equal(res.h['Content-Disposition'], undefined);
    assert.equal(res.h['X-Export-Filename'], 'uji-2026-12-01.pdf');
    assert.equal(res.h['X-Export-Count'], '1');
    assert.equal(res.h['X-Export-Truncated'], 'false');
    assert.match(res.h['Access-Control-Expose-Headers'], /X-Export-Filename/);
    assert.equal((res.body() as Buffer).subarray(0, 5).toString(), '%PDF-');
  });
  it('xlsx/csv tetap memakai Content-Disposition + X-Export-Filename', () => {
    for (const [type, name] of [
      ['text/csv; charset=utf-8', 'a.csv'],
      ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'a.xlsx']
    ]) {
      const res = fakeRes();
      sendExportFile(res, { buffer: Buffer.from('x'), filename: name, contentType: type, count: 0, truncated: false });
      assert.equal(res.h['Content-Disposition'], `attachment; filename="${name}"`);
      assert.equal(res.h['X-Export-Filename'], name);
    }
  });
  it('PDF valid untuk semua bagian laporan dan jejak audit', async () => {
    const exporter = new ReportsExportService(new ReportsService(prisma), prisma);
    for (const bagian of REPORT_EXPORT_BAGIAN) {
      const f = await exporter.export({ format: 'pdf', bagian, dateFrom: '2026-11-30T17:00:00.000Z' }, superAdmin);
      assert.equal(f.buffer.subarray(0, 5).toString(), '%PDF-', bagian);
      assert.equal(f.contentType, 'application/pdf');
    }
    const audit = await new AuditLogService(prisma).exportFile({} as never, superAdmin, 'pdf');
    assert.equal(audit.buffer.subarray(0, 5).toString(), '%PDF-');
  });
});

describe('A3-1 ekspor setoran csv/xlsx/pdf', () => {
  it('tiga format, tercatat di audit; non-admin 403; tanpa format = CSV lama', async () => {
    await deposit(kA.id, anggotaA.membershipId);
    for (const format of EXPORT_FORMATS) {
      const f = await ringkasan.exportFile({ komunitasId: kA.id }, adminA, format);
      assert.ok(f.count >= 1);
      assert.equal(f.truncated, false);
      assert.ok(f.filename.endsWith(`.${format}`));
      if (format === 'pdf') assert.equal(f.buffer.subarray(0, 5).toString(), '%PDF-');
      if (format === 'xlsx') assert.equal(f.buffer.subarray(0, 2).toString(), 'PK');
      if (format === 'csv') assert.match(f.buffer.toString('utf8'), /Tanggal catat,Tanggal timbang,Status/);
    }
    assert.ok((await prisma.auditLog.count({ where: { actorId: adminA.id, action: 'WASTE_TRANSACTIONS_EXPORTED' } })) >= 3);
    await assert.rejects(ringkasan.exportFile({ komunitasId: kA.id }, petugasA.auth, 'csv'), ForbiddenException);
    await assert.rejects(ringkasan.exportFile({ komunitasId: kA.id }, adminOther, 'csv'), ForbiddenException);
    const legacy = await ringkasan.exportCsv({ komunitasId: kA.id }, adminA);
    assert.match(legacy.csv, /id,tanggal_catat/);
  });
});

describe('A3-5 filter umur menunggu dan lapor mandiri', () => {
  it('ageMinDays dan selfReported di daftar dan ringkasan', async () => {
    const kx = await approved(KEC);
    const old = await deposit(kx.id, null, { weighedAt: ago(10 * DAY) });
    await prisma.wasteTransaction.update({ where: { id: old.id }, data: { createdAt: ago(10 * DAY) } });
    await deposit(kx.id, null);
    const self = await deposit(kx.id, null);
    await prisma.wasteTransaction.update({ where: { id: self.id }, data: { selfReported: true } });

    const list = (q: object) => waste.service.findMany({ komunitasId: kx.id, pageSize: 50, ...q } as never, adminA);
    assert.equal((await list({})).total, 3);
    const aged = await list({ status: 'SUBMITTED', ageMinDays: 7 });
    assert.deepEqual(
      aged.items.map((i) => i.id),
      [old.id]
    );
    assert.equal((await list({ ageMinDays: 0 })).total, 3);
    const mine = await list({ selfReported: 'true' });
    assert.deepEqual(
      mine.items.map((i) => i.id),
      [self.id]
    );
    assert.equal((await list({ selfReported: 'false' })).total, 2);
    // Dengan filter tanggal ikut: createdAt tidak saling menimpa.
    const both = await list({ ageMinDays: 7, dateFrom: ago(30 * DAY).toISOString() });
    assert.deepEqual(
      both.items.map((i) => i.id),
      [old.id]
    );

    const s = await ringkasan.summary({ komunitasId: kx.id, ageMinDays: 7 } as never, adminA);
    assert.equal(s.total, 1);
    const s2 = await ringkasan.summary({ komunitasId: kx.id, selfReported: 'true' } as never, adminA);
    assert.equal(s2.total, 1);
  });
});

describe('A3-D1 verifikasi massal Admin + A3-D2 verifikasi tunggal', () => {
  it('massal: yang terkena pemisahan tugas dilewati; Pengurus dinotifikasi satu kali; ringkasan', async () => {
    const owner = await staff(kA.id, 'PENGURUS'); // pemilik setoran = Pengurus -> PETUGAS_SAJA
    const normal1 = await deposit(kA.id, anggotaA.membershipId);
    const normal2 = await deposit(kA.id, anggotaA.membershipId);
    const sep = await deposit(kA.id, owner.membershipId);
    const before = (await notifFor(pengurusA.user)).length;
    const r = await waste.service.bulkVerify([normal1.id, sep.id, normal2.id, 'tidak-ada'], adminA);
    assert.equal(r.verified, 2);
    assert.equal(r.skipped, 1);
    assert.equal(r.failed, 1);
    assert.equal(r.ringkasan.berhasil, 2);
    assert.equal(r.ringkasan.dilewati.length, 1);
    assert.equal(r.ringkasan.dilewati[0].id, sep.id);
    assert.match(r.ringkasan.dilewati[0].alasan, /pemisahan tugas/i);
    const skipped = r.results.find((x) => x.id === sep.id)!;
    assert.equal((skipped as { code?: string }).code, 'PEMISAHAN_TUGAS');
    assert.equal((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: sep.id } })).status, 'SUBMITTED');
    assert.equal((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: normal1.id } })).status, 'VERIFIED');
    // Satu notifikasi ringkas per komunitas (bukan per setoran).
    const after = await notifFor(pengurusA.user);
    assert.equal(after.length, before + 1);
    assert.match(after[0].body, /verifikasi massal setoran \(2 setoran\)/);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: normal1.id, action: 'WASTE_TRANSACTION_STATUS_CHANGED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
  });

  it('massal oleh non-Admin: perilaku lama (tanpa dilewati)', async () => {
    const d = await deposit(kA.id, anggotaA.membershipId);
    const r = await waste.service.bulkVerify([d.id], pengurusA.auth);
    assert.equal(r.verified, 1);
    assert.equal(r.skipped, 0);
  });

  it('tunggal: alasan wajib hanya bila verifikasiOleh terisi; selalu byAdmin + notifikasi', async () => {
    const owner = await staff(kA.id, 'PENGURUS');
    const sep = await deposit(kA.id, owner.membershipId);
    await assert.rejects(waste.service.updateStatus(sep.id, 'VERIFIED', adminA), BadRequestException);
    await assert.rejects(waste.service.updateStatus(sep.id, 'VERIFIED', adminA, 'abc'), BadRequestException);
    const n = (await notifFor(pengurusA.user)).length;
    await waste.service.updateStatus(sep.id, 'VERIFIED', adminA, 'Petugas tidak tersedia, Admin memverifikasi');
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: sep.id, action: 'WASTE_TRANSACTION_STATUS_CHANGED' } });
    const diff = log.diff as { byAdmin?: boolean; reason?: string; pemisahanTugas?: string };
    assert.equal(diff.byAdmin, true);
    assert.equal(diff.reason, 'Petugas tidak tersedia, Admin memverifikasi');
    assert.equal(diff.pemisahanTugas, 'PETUGAS_SAJA');
    assert.equal((await notifFor(pengurusA.user)).length, n + 1);

    const normal = await deposit(kA.id, anggotaA.membershipId);
    await waste.service.updateStatus(normal.id, 'VERIFIED', adminA); // tanpa alasan: boleh
    const log2 = await prisma.auditLog.findFirstOrThrow({ where: { entityId: normal.id, action: 'WASTE_TRANSACTION_STATUS_CHANGED' } });
    assert.equal((log2.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((await notifFor(pengurusA.user)).length, n + 2);
    // Non-Admin: tanpa byAdmin.
    const d3 = await deposit(kA.id, anggotaA.membershipId);
    await waste.service.updateStatus(d3.id, 'VERIFIED', pengurusA.auth);
    const log3 = await prisma.auditLog.findFirstOrThrow({ where: { entityId: d3.id, action: 'WASTE_TRANSACTION_STATUS_CHANGED' } });
    assert.equal('byAdmin' in (log3.diff as object), false);
  });
});

describe('A3-4 Ingatkan Petugas', () => {
  it('per komunitas: notifikasi ke Petugas/Pengurus aktif, throttle 24 jam, 429 + nextAllowedAt', async () => {
    const kx = await approved(KEC);
    const pg = await staff(kx.id, 'PENGURUS');
    const pt = await staff(kx.id, 'PETUGAS');
    const ang = await staff(kx.id, 'ANGGOTA');
    await deposit(kx.id, ang.membershipId);
    await deposit(kx.id, ang.membershipId);
    const r = await wasteAdmin.remind({ komunitasId: kx.id, note: 'Mohon segera' }, adminA);
    assert.equal(r.sent, 2);
    assert.equal(r.pending, 2);
    assert.equal((await notifFor(pt.user)).length, 1);
    assert.equal((await notifFor(pg.user)).length, 1);
    assert.equal((await notifFor(ang.user)).length, 0);
    assert.match((await notifFor(pt.user))[0].body, /2 setoran menunggu verifikasi.*Mohon segera/);
    await assert.rejects(wasteAdmin.remind({ komunitasId: kx.id }, adminA), (e: unknown) => {
      assert.ok(e instanceof HttpException);
      assert.equal(e.getStatus(), 429);
      const data = (e.getResponse() as { data: { code: string; nextAllowedAt: string } }).data;
      assert.equal(data.code, 'REMIND_THROTTLED');
      assert.ok(new Date(data.nextAllowedAt).getTime() > Date.now());
      return true;
    });
    // Setelah 24 jam lewat: boleh lagi.
    const again = await wasteAdmin.remind({ komunitasId: kx.id }, adminA, new Date(Date.now() + 25 * HOUR));
    assert.equal(again.sent, 2);
  });
  it('per setoran: pemisahan tugas membatasi penerima; validasi dan akses', async () => {
    const owner = await staff(kA.id, 'PENGURUS');
    const sep = await deposit(kA.id, owner.membershipId); // PETUGAS_SAJA
    const r = await wasteAdmin.remind({ transactionId: sep.id }, adminA);
    assert.equal(r.sent, 1); // hanya Petugas A
    assert.equal(r.transactionId, sep.id);
    await assert.rejects(wasteAdmin.remind({ transactionId: sep.id }, adminA), HttpException);
    await assert.rejects(wasteAdmin.remind({}, adminA), BadRequestException);
    await assert.rejects(wasteAdmin.remind({ komunitasId: kA.id, transactionId: sep.id }, adminA), BadRequestException);
    await assert.rejects(wasteAdmin.remind({ komunitasId: kA.id }, pengurusA.auth), ForbiddenException);
    await assert.rejects(wasteAdmin.remind({ komunitasId: kA.id }, adminOther), ForbiddenException);
    const done = await deposit(kA.id, anggotaA.membershipId, { status: 'VERIFIED' });
    await assert.rejects(wasteAdmin.remind({ transactionId: done.id }, adminA), BadRequestException);
  });
});

describe('A3-6 409 nilai katalog: rupiah dan poin', () => {
  it('payload memuat nilai lama + nilai katalog (rupiah) dan poin; PAKAI_KATALOG menyelesaikan', async () => {
    const w = buildWasteService(prisma, { ledgerWrite: true });
    const item = await makeCatalogItem(prisma, { komunitasId: kA.id, currentPrice: 2000, createdAt: ago(30 * DAY) });
    const d = await deposit(kA.id, anggotaA.membershipId, { lines: [{ catalogItemId: item.id, qty: 2, unitPrice: 1000 }] });
    await assert.rejects(w.service.updateStatus(d.id, 'VERIFIED', adminA), (e: unknown) => {
      assert.ok(e instanceof ConflictException);
      const data = (e.getResponse() as { data: Record<string, unknown> }).data as {
        kode: string;
        nilaiTercatat: number;
        nilaiKatalog: number;
        rupiah: { lama: number; katalog: number };
        poin: { lama: number; katalog: number; berubah: boolean };
      };
      assert.equal(data.kode, 'NILAI_BERBEDA');
      assert.deepEqual(data.rupiah, { lama: 2000, katalog: 4000 });
      assert.equal(data.nilaiTercatat, 2000);
      assert.equal(data.nilaiKatalog, 4000);
      assert.equal(typeof data.poin.lama, 'number');
      assert.equal(data.poin.lama, data.poin.katalog);
      assert.equal(data.poin.berubah, false);
      return true;
    });
    await w.service.updateStatus(d.id, 'VERIFIED', adminA, undefined, 'PAKAI_KATALOG');
    assert.equal(Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } })).totalValue), 4000);
  });
});

describe('A3-D3 Admin mengikuti batas mundur; jendela koreksi 365 hari', () => {
  const lines = [{ material: 'Bahan uji', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 1000, direction: 'OUTPUT' }];
  it('memundurkan tanggal timbang melewati backdateLimitDays (14) ditolak untuk Admin; dalam batas lolos', async () => {
    const d = await deposit(kA.id, anggotaA.membershipId);
    const dto = (daysAgo: number) =>
      ({ totalWeightKg: 2, lines, weighedAt: ago(daysAgo * DAY).toISOString(), reason: 'Koreksi tanggal timbang' }) as never;
    await assert.rejects(waste.service.correctByStaff(d.id, dto(30), adminA), /14 hari/);
    await waste.service.correctByStaff(d.id, dto(3), adminA);
    assert.ok((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } })).weighedAt!.getTime() < Date.now() - 2 * DAY);
  });
  it('jendela koreksi Admin = 365 hari dari tanggal timbang', async () => {
    const tooOld = await deposit(kA.id, anggotaA.membershipId, { weighedAt: ago(400 * DAY) });
    const ok = await deposit(kA.id, anggotaA.membershipId, { weighedAt: ago(200 * DAY) });
    const dto = { totalWeightKg: 2, lines, reason: 'Koreksi data lama', notes: 'Koreksi data lama' } as never;
    await assert.rejects(waste.service.correctByStaff(tooOld.id, dto, adminA), /365 hari/);
    await waste.service.correctByStaff(ok.id, dto, adminA);
  });
});

describe('A3-8 katalog: alasan Admin, bandingkan harga, impor CSV', () => {
  const cat = () => new WasteCatalogService(prisma);
  const adm = () => new WasteCatalogAdminService(prisma);

  it('PATCH/price/arsip/jadwal/hapus katalog komunitas oleh Admin: alasan wajib + audit byAdmin + notifikasi; Pengurus tanpa', async () => {
    const item = await makeCatalogItem(prisma, { komunitasId: kA.id, currentPrice: 1000 });
    await assert.rejects(cat().update(item.id, { name: 'Baru' } as never, adminA), BadRequestException);
    const n = (await notifFor(pengurusA.user)).length;
    await cat().update(item.id, { name: `Nama ${sfx}`, reason: 'Samakan penamaan' } as never, adminA);
    let log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: item.id, action: 'CATALOG_ITEM_UPDATED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((log.diff as { reason?: string }).reason, 'Samakan penamaan');
    assert.equal((await notifFor(pengurusA.user)).length, n + 1);

    await assert.rejects(cat().updatePrice(item.id, { price: 1500 } as never, adminA), BadRequestException);
    await cat().updatePrice(item.id, { price: 1500, reason: 'Harga pasar naik' } as never, adminA);
    log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: item.id, action: 'CATALOG_PRICE_CHANGED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((await notifFor(pengurusA.user)).length, n + 2);

    const future = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10);
    await cat().updatePrice(item.id, { price: 1700, effectiveFrom: future, reason: 'Jadwalkan kenaikan' } as never, adminA);
    log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: item.id, action: 'CATALOG_PRICE_SCHEDULED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    await assert.rejects(cat().cancelScheduledPrice(item.id, adminA), BadRequestException);
    await cat().cancelScheduledPrice(item.id, adminA, 'Jadwal dibatalkan');

    await cat().update(item.id, { status: 'ARCHIVED', reason: 'Tidak lagi dikumpulkan' } as never, adminA);
    log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: item.id, action: 'CATALOG_ITEM_ARCHIVED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    const notifs = await notifFor(pengurusA.user);
    assert.ok(notifs.some((x) => /pengarsipan jenis katalog/.test(x.body)));

    await assert.rejects(cat().remove(item.id, adminA), BadRequestException);
    await cat().remove(item.id, adminA, 'Dobel dengan item lain');
    // Pengurus: tanpa alasan, tanpa byAdmin.
    const item2 = await makeCatalogItem(prisma, { komunitasId: kA.id, currentPrice: 1000 });
    const n2 = (await notifFor(pengurusA.user)).length;
    await cat().updatePrice(item2.id, { price: 1200 } as never, pengurusA.auth);
    log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: item2.id, action: 'CATALOG_PRICE_CHANGED' } });
    assert.equal('byAdmin' in (log.diff as object), false);
    assert.equal((await notifFor(pengurusA.user)).length, n2);
  });

  it('compare: harga item sama di komunitas sesuai wilayah + selisih dari acuan', async () => {
    const sku = `A3I-${sfx}CMP`;
    const ref = await prisma.wasteCatalogItem.create({
      data: { komunitasId: null, sku, name: `Botol ${sfx}`, category: 'PLASTIK', uom: 'KG', currentPrice: 3000, status: 'ACTIVE' }
    });
    track.refItems.push(ref.id);
    const mk = (komunitasId: string, price: number) =>
      prisma.wasteCatalogItem.create({
        data: { komunitasId, sku, name: `Botol ${sfx}`, category: 'PLASTIK', uom: 'KG', currentPrice: price, status: 'ACTIVE' }
      });
    const a = await mk(kA.id, 3500);
    const b = await mk(kB.id, 2800);
    const c = await mk(kC.id, 3100);
    const forSuper = await adm().compare(ref.id, superAdmin);
    assert.equal(forSuper.length, 3);
    const row = (id: string) => forSuper.find((r) => r.itemId === id)!;
    assert.equal(row(a.id).selisihDariAcuan, 500);
    assert.equal(row(b.id).selisihDariAcuan, -200);
    assert.equal(row(c.id).komunitasName, kC.name);
    assert.equal(row(a.id).acuanPrice, 3000);
    assert.ok(row(a.id).effectiveFrom);
    for (const k of ['komunitasId', 'komunitasName', 'price', 'effectiveFrom', 'selisihDariAcuan']) assert.ok(k in row(a.id));
    // Pagar wilayah: Admin Wilayah KEC hanya melihat A dan B.
    const forA = await adm().compare(a.id, adminA);
    assert.deepEqual(forA.map((r) => r.itemId).sort(), [a.id, b.id].sort());
    assert.equal(forA.find((r) => r.itemId === a.id)!.selisihDariAcuan, 500);
    await assert.rejects(adm().compare(c.id, adminA), ForbiddenException);
    await assert.rejects(adm().compare(a.id, pengurusA.auth), ForbiddenException);
  });

  it('impor CSV: templat, pratinjau, SKU ganda dilewati, galat, terapkan, hanya Super Admin', async () => {
    const t = adm().template();
    assert.match(t.csv, /sku,nama,kategori,satuan,harga,petunjuk/);
    assert.deepEqual(parseCsv('a,"b,c"\r\n"d""e",f\n')[1], ['d"e', 'f']);
    const p = (n: string) => `A3I-${sfx}-${n}`;
    const csv = [
      'sku,nama,kategori,satuan,harga,petunjuk',
      `${p('1')},Kardus ${sfx},KERTAS,KG,1500,Kering`,
      `${p('2')},Gelas ${sfx},PLASTIK,KG,,`,
      `${p('1')},Dobel ${sfx},KERTAS,KG,1500,`,
      `${p('3')},Salah kategori,BUKAN,KG,100,`,
      `${p('4')},Harga rusak,KACA,KG,12abc,`
    ].join('\n');
    await assert.rejects(adm().importCsv(csv, 'pratinjau', adminA), ForbiddenException);
    const pre = await adm().importCsv(csv, 'pratinjau', superAdmin);
    assert.equal(pre.valid.length, 2);
    assert.equal(pre.dilewati.length, 1);
    assert.equal(pre.dilewati[0].baris, 4);
    assert.match(pre.dilewati[0].alasan, /SKU ganda/);
    assert.deepEqual(
      pre.galat.map((g) => g.baris),
      [5, 6]
    );
    assert.equal(await prisma.wasteCatalogItem.count({ where: { sku: { startsWith: `A3I-${sfx}-` }, komunitasId: null } }), 0);
    await assert.rejects(adm().importCsv(csv, 'terapkan', superAdmin), BadRequestException); // ada galat

    const good = csv.split('\n').slice(0, 4).join('\n'); // header + 1 + 2 + dobel
    const ok = await adm().importCsv(good, 'terapkan', superAdmin);
    assert.equal(ok.dibuat, 2);
    const created = await prisma.wasteCatalogItem.findMany({
      where: { sku: { startsWith: `A3I-${sfx}-` }, komunitasId: null },
      orderBy: { sku: 'asc' }
    });
    assert.equal(created.length, 2);
    assert.equal(created[0].status, 'ACTIVE');
    assert.equal(created[1].status, 'PENDING');
    // Impor ulang: SKU sudah ada dilewati.
    const again = await adm().importCsv(good, 'pratinjau', superAdmin);
    assert.equal(again.valid.length, 0);
    assert.ok(again.dilewati.some((d) => /sudah ada/.test(d.alasan)));
    await assert.rejects(adm().importCsv('nama,harga\nx,1', 'terapkan', superAdmin), BadRequestException);
  });
});

describe('A3-9 peringkat: periode, cari, urut poin', () => {
  it('period bulan vs all_time; search; urut=poin mengecualikan komunitas RUPIAH dan melaporkan jumlahnya', async () => {
    const kec = `A3L-${sfx}`;
    const kx = await approved(kec);
    const kr = await approved(kec, 'RUPIAH');
    const admL = await admin('REGIONAL_ADMIN', kec);
    const a1 = await staff(kx.id, 'ANGGOTA');
    const a2 = await staff(kx.id, 'ANGGOTA');
    const a3 = await staff(kr.id, 'ANGGOTA');
    const pt = await staff(kx.id, 'PETUGAS');
    const dep = (m: string, k: string, kg: number, when: Date) =>
      makeDepositWithLines(prisma, {
        komunitasId: k,
        petugasMembershipId: pt.membershipId,
        anggotaMembershipId: m,
        lines: [{ catalogItemId: null, qty: kg, unitPrice: 100 }],
        weighedAt: when,
        status: 'VERIFIED'
      });
    const earn = (membershipId: string, points: number, when: Date) =>
      prisma.pointsLedgerEntry.create({
        data: { membershipId, type: 'EARN', points, balanceAfter: points, description: 'uji', createdAt: when }
      });
    const lastYear = new Date(Date.now() - 400 * DAY);
    await dep(a1.membershipId, kx.id, 5, ago(1 * HOUR));
    await dep(a1.membershipId, kx.id, 50, lastYear);
    await dep(a2.membershipId, kx.id, 20, ago(1 * HOUR));
    await dep(a3.membershipId, kr.id, 99, ago(1 * HOUR));
    await earn(a1.membershipId, 10, ago(1 * HOUR));
    await earn(a1.membershipId, 500, lastYear);
    await earn(a2.membershipId, 40, ago(1 * HOUR));
    await earn(a3.membershipId, 900, ago(1 * HOUR));
    const lb = new LeaderboardService(prisma);

    const all = await lb.getAnggotaBoard(admL, 'global', undefined, 50, 1, { period: 'all_time' });
    assert.equal(all.period, 'all_time');
    assert.equal(all.items.length, 3);
    assert.equal(all.items[0].totalWeightKg, 99); // berat: a3 dulu
    assert.deepEqual(all.dikecualikan, { komunitas: 0, anggota: 0 });
    const a1All = all.items.find((i) => i.membershipId === a1.membershipId)!;
    assert.equal(a1All.totalWeightKg, 55);
    assert.equal(a1All.lifetimePoints, 510);

    const bulan = await lb.getAnggotaBoard(admL, 'global', undefined, 50, 1, { period: 'bulan' });
    assert.equal(bulan.period, 'bulan');
    const a1B = bulan.items.find((i) => i.membershipId === a1.membershipId)!;
    assert.equal(a1B.totalWeightKg, 5);
    assert.equal(a1B.lifetimePoints, 10);
    const tahun = await lb.getAnggotaBoard(admL, 'global', undefined, 50, 1, { period: 'tahun' });
    assert.equal(tahun.period, 'tahun');

    const poin = await lb.getAnggotaBoard(admL, 'global', undefined, 50, 1, { urut: 'poin' });
    assert.equal(poin.urut, 'poin');
    assert.deepEqual(poin.dikecualikan, { komunitas: 1, anggota: 1 });
    assert.equal(poin.items.length, 2);
    assert.ok(!poin.items.some((i) => i.membershipId === a3.membershipId));
    assert.equal(poin.items[0].membershipId, a1.membershipId); // 510 poin > 40

    const cari = await lb.getAnggotaBoard(admL, 'global', undefined, 50, 1, { search: 'zzzz-tidak-ada' });
    assert.equal(cari.items.length, 0);
    assert.equal(cari.total, 0);
    const nameA2 = (await prisma.user.findUniqueOrThrow({ where: { id: a2.user } })).name;
    const found = await lb.getAnggotaBoard(admL, 'global', undefined, 50, 1, { search: nameA2.toUpperCase() });
    assert.equal(found.items.length, 1);
    assert.equal(found.items[0].membershipId, a2.membershipId);
    assert.equal(found.items[0].rank, 3); // peringkat asli dipertahankan: a3 99 kg, a1 55 kg, a2 20 kg
  });
});

describe('A3-10 aturan poin hanya Super Admin', () => {
  it('REGIONAL_ADMIN 403; Super Admin lolos dan alasan opsional masuk audit', async () => {
    const svc = new PointRulesService(prisma);
    const current = await svc.get();
    const dto = { pointsPerKg: current.pointsPerKg, keaktifanPoints: current.keaktifanPoints, eventPoints: current.eventPoints };
    try {
      await assert.rejects(svc.update(dto, adminA.id), ForbiddenException);
      await svc.update({ ...dto, reason: 'Selaraskan dengan kebijakan baru' }, superAdmin.id);
      const log = await prisma.auditLog.findFirstOrThrow({
        where: { actorId: superAdmin.id, action: 'POINT_RULES_UPDATED' },
        orderBy: { createdAt: 'desc' }
      });
      assert.equal((log.diff as { reason?: string }).reason, 'Selaraskan dengan kebijakan baru');
      assert.ok((log.diff as { sebelum?: object }).sebelum);
      await svc.update(dto, superAdmin.id);
      const log2 = await prisma.auditLog.findFirstOrThrow({
        where: { actorId: superAdmin.id, action: 'POINT_RULES_UPDATED' },
        orderBy: { createdAt: 'desc' }
      });
      assert.equal('reason' in (log2.diff as object), false);
    } finally {
      await prisma.pointRule.update({
        where: { id: 'default' },
        data: { pointsPerKg: current.pointsPerKg, keaktifanPoints: current.keaktifanPoints, eventPoints: current.eventPoints }
      });
    }
  });
});

describe('A3-D9 konsistensi alasan Admin', () => {
  it('batal Setoran Bank: Admin wajib alasan 5..300; audit byAdmin; Pengurus dinotifikasi; Pengurus tanpa', async () => {
    const svc = new CashSettlementsService(prisma, waste.service, undefined as never, { notify: async () => undefined } as never);
    const mkSettlement = async () => {
      const d = await deposit(kA.id, anggotaA.membershipId, { status: 'VERIFIED' });
      const s = await prisma.cashSettlement.create({
        data: {
          komunitasId: kA.id,
          createdById: pengurusA.user,
          totalReceived: 2000,
          items: { create: [{ transactionId: d.id, suggestedAmount: 2000, finalAmount: 2000 }] }
        }
      });
      return s.id;
    };
    const s1 = await mkSettlement();
    await assert.rejects(svc.cancel(kA.id, s1, adminA, 'abc'), BadRequestException);
    await assert.rejects(svc.cancel(kA.id, s1, adminA, ''), BadRequestException);
    const n = (await notifFor(pengurusA.user)).length;
    await svc.cancel(kA.id, s1, adminA, 'Salah memilih setoran');
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: s1, action: 'CASH_SETTLEMENT_CANCELLED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((await notifFor(pengurusA.user)).length, n + 1);
    const s2 = await mkSettlement();
    const n2 = (await notifFor(pengurusA.user)).length;
    await svc.cancel(kA.id, s2, pengurusA.auth, 'ok');
    const log2 = await prisma.auditLog.findFirstOrThrow({ where: { entityId: s2, action: 'CASH_SETTLEMENT_CANCELLED' } });
    assert.equal('byAdmin' in (log2.diff as object), false);
    assert.equal((await notifFor(pengurusA.user)).length, n2);
  });

  it('pengajuan koreksi: setujui dan tolak oleh Admin wajib alasan; byAdmin + notifikasi', async () => {
    const svc = new CorrectionRequestsService(prisma, waste.service, { notify: async () => undefined } as never);
    const lines = [{ material: 'Bahan uji', wasteType: 'PLASTIK', qty: 3, uom: 'KG', unitPrice: 1000, direction: 'OUTPUT' }];
    const mk = async () => {
      const d = await deposit(kA.id, anggotaA.membershipId, { status: 'VERIFIED' });
      const r = await prisma.wasteTransactionCorrectionRequest.create({
        data: {
          wasteTransactionId: d.id,
          komunitasId: kA.id,
          requestedById: petugasA.user,
          payload: { totalWeightKg: 3, lines } as never,
          reason: 'Salah timbang'
        }
      });
      return { d, r };
    };
    const a = await mk();
    await assert.rejects(svc.approve(a.r.id, adminA), BadRequestException);
    await assert.rejects(svc.approve(a.r.id, adminA, 'abc'), BadRequestException);
    const n = (await notifFor(pengurusA.user)).length;
    await svc.approve(a.r.id, adminA, 'Bukti timbang valid');
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: a.r.id, action: 'CORRECTION_REQUEST_APPROVED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.ok((await notifFor(pengurusA.user)).length >= n + 1);

    const b = await mk();
    await assert.rejects(svc.reject(b.r.id, { note: 'no' }, adminA), BadRequestException);
    const n2 = (await notifFor(pengurusA.user)).length;
    await svc.reject(b.r.id, { note: 'Bukti tidak cukup' }, adminA);
    const log2 = await prisma.auditLog.findFirstOrThrow({ where: { entityId: b.r.id, action: 'CORRECTION_REQUEST_REJECTED' } });
    assert.equal((log2.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((await notifFor(pengurusA.user)).length, n2 + 1);

    // Pengurus: alasan lama (note >= 1), tanpa byAdmin.
    const c = await mk();
    await svc.reject(c.r.id, { note: 'x' }, pengurusA.auth);
    const log3 = await prisma.auditLog.findFirstOrThrow({ where: { entityId: c.r.id, action: 'CORRECTION_REQUEST_REJECTED' } });
    assert.equal('byAdmin' in (log3.diff as object), false);
  });
});
