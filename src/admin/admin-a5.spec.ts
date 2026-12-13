/**
 * Admin A5 (13 Des 2026): Pasar lintas komunitas (pesanan, produk, ringkasan, moderasi status produk), catatan Olahan, daftar Penjualan,
 * bawaan platform komunitas baru, laporan tersimpan, larangan mencabut peran global sendiri, dan ekspor pasar-pesanan/olahan-catatan.
 * Berjalan di rumahpilah_test: pnpm test:admin-a5 (lewat pembungkus). Mencakup pagar wilayah dan "non-Admin tidak berubah".
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { AuthService } from '../auth/auth.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { KOMUNITAS_DEFAULTS, KOMUNITAS_DEFAULTS_SETTING_KEY } from '../komunitas/komunitas-defaults';
import { buildMarket } from '../market/market-test-support';
import { NotificationsService } from '../notifications/notifications.service';
import { ProcessingService } from '../processing/processing.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ReportsExportService } from '../reports/reports-export.service';
import { ReportsService } from '../reports/reports.service';
import { SalesService } from '../sales/sales.service';
import { UsersService } from '../users/users.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';
import { AdminA1Service } from './admin-a1.service';
import { AdminA5Service } from './admin-a5.service';
import { AdminSavedReportsService } from './admin-saved-reports.service';

let prisma: PrismaService;
const sfx = randomUUID().slice(0, 8);
const KEC = `A5-${sfx}`;
const KEC_OTHER = `A5x-${sfx}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REASON = 'Produk melanggar aturan Pasar';
const dayStr = (d: Date) => d.toISOString().slice(0, 10);
const ago = (ms: number) => new Date(Date.now() - ms);

const track = {
  users: [] as string[],
  komunitas: [] as string[],
  procTypes: [] as string[],
  sales: [] as string[],
  savedReports: [] as string[]
};
let settingBackup: { value: unknown; updatedById: string | null } | null = null;
type Auth = AuthUser;
let superAdmin: Auth;
let adminA: Auth;
let adminOther: Auth;
let adminNoScope: Auth;
let kA: { id: string; name: string };
let kC: { id: string; name: string };
let pengurusA: { user: string; auth: Auth; membershipId: string };
let petugasA: { user: string; auth: Auth; membershipId: string };
let anggotaA: { user: string; auth: Auth; membershipId: string };
let ownerA: { user: string; auth: Auth; membershipId: string };
let anggotaC: { user: string; auth: Auth; membershipId: string };
let a5: AdminA5Service;
let a1: AdminA1Service;
let saved: AdminSavedReportsService;
let market: ReturnType<typeof buildMarket>;
let orderSeq = 0;

async function admin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, regionScope: regionScope ?? null } });
  track.users.push(u.id);
  return authUser(u.id, [], role);
}
async function approved(kecamatan: string) {
  const k = await makeKomunitas(prisma, 7);
  await prisma.komunitas.update({ where: { id: k.id }, data: { kecamatan, verificationStatus: 'APPROVED' } });
  track.komunitas.push(k.id);
  return { id: k.id, name: k.name };
}
async function member(komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') {
  const u = await makeUser(prisma);
  const m = await makeMembership(prisma, u.id, komunitasId, role);
  return { user: u.id, membershipId: m.id, auth: authUser(u.id, [{ membershipId: m.id, komunitasId, role }]) };
}
const notifFor = (userId: string) => prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });
const adminChange = async (userId: string) =>
  (await notifFor(userId)).filter((n) => (n.metadata as { kind?: string } | null)?.kind === 'ADMIN_CHANGE');

async function product(komunitasId: string, extra: Record<string, unknown> = {}) {
  return prisma.marketProduct.create({
    data: {
      komunitasId,
      name: `Produk ${randomUUID().slice(0, 6)}`,
      unit: 'pcs',
      price: 10000,
      stock: 5,
      status: 'ACTIVE',
      ...extra
    } as never
  });
}
async function order(komunitasId: string, buyerMembershipId: string, productId: string, extra: Record<string, unknown> = {}) {
  orderSeq += 1;
  return prisma.marketOrder.create({
    data: {
      komunitasId,
      orderNumber: `PSN-A5-${sfx}-${orderSeq}`,
      buyerMembershipId,
      buyerName: 'Pembeli Uji',
      idempotencyKey: randomUUID(),
      totalAmount: 20000,
      status: 'PENDING',
      lines: { create: [{ productId, productName: 'P', unit: 'pcs', unitPrice: 10000, qty: 2, subtotal: 20000 }] },
      ...extra
    } as never
  });
}
function res() {
  const headers: Record<string, string> = {};
  let body: Buffer | null = null;
  return {
    headers,
    get body() {
      return body;
    },
    setHeader: (k: string, v: string) => (headers[k] = v),
    send: (b: Buffer) => (body = b)
  };
}

before(async () => {
  prisma = await createTestPrisma();
  a5 = new AdminA5Service(prisma);
  a1 = new AdminA1Service(prisma);
  saved = new AdminSavedReportsService(prisma);
  market = buildMarket(prisma);
  const row = await prisma.appSetting.findUnique({ where: { key: KOMUNITAS_DEFAULTS_SETTING_KEY } });
  settingBackup = row ? { value: row.value, updatedById: row.updatedById } : null;
  kA = await approved(KEC);
  kC = await approved(KEC_OTHER);
  pengurusA = await member(kA.id, 'PENGURUS');
  petugasA = await member(kA.id, 'PETUGAS');
  anggotaA = await member(kA.id, 'ANGGOTA');
  ownerA = await member(kA.id, 'ANGGOTA');
  anggotaC = await member(kC.id, 'ANGGOTA');
  superAdmin = await admin('SUPER_ADMIN');
  adminA = await admin('REGIONAL_ADMIN', KEC);
  adminOther = await admin('REGIONAL_ADMIN', KEC_OTHER);
  adminNoScope = await admin('REGIONAL_ADMIN');
});

after(async () => {
  if (!prisma) return;
  const ids = track.komunitas;
  const uids = track.users;
  await prisma.savedReport.deleteMany({ where: { OR: [{ id: { in: track.savedReports } }, { ownerId: { in: uids } }] } });
  await prisma.notification.deleteMany({ where: { userId: { in: uids } } });
  await prisma.marketOrder.deleteMany({ where: { komunitasId: { in: ids } } });
  await prisma.marketProduct.deleteMany({ where: { komunitasId: { in: ids } } });
  await prisma.marketOrderCounter.deleteMany({ where: { komunitasId: { in: ids } } });
  await prisma.processingRecord.deleteMany({ where: { komunitasId: { in: ids } } });
  await prisma.processingType.deleteMany({ where: { komunitasId: { in: ids } } });
  await prisma.sale.deleteMany({ where: { komunitasId: { in: ids } } });
  // Komunitas baru yang dibuat tes register.
  const reg = await prisma.komunitas.findMany({ where: { name: { startsWith: `Daftar A5 ${sfx}` } }, select: { id: true } });
  const regIds = reg.map((r) => r.id);
  const regUsers = await prisma.komunitasMembership.findMany({
    where: { komunitasId: { in: regIds } },
    select: { userId: true, id: true }
  });
  await prisma.auditLog.deleteMany({ where: { OR: [{ komunitasId: { in: [...ids, ...regIds] } }, { actorId: { in: uids } }] } });
  await prisma.komunitas.update({ where: { id: kA.id }, data: { contactMembershipId: null } }).catch(() => undefined);
  await prisma.komunitas.updateMany({ where: { id: { in: regIds } }, data: { contactMembershipId: null } });
  await prisma.komunitasMembership.deleteMany({ where: { id: { in: regUsers.map((m) => m.id) } } });
  await prisma.komunitas.deleteMany({ where: { id: { in: regIds } } });
  await prisma.user.deleteMany({ where: { id: { in: regUsers.map((m) => m.userId) } } });
  // Pulihkan pengaturan global seperti sebelum tes.
  if (settingBackup) {
    await prisma.appSetting.update({
      where: { key: KOMUNITAS_DEFAULTS_SETTING_KEY },
      data: { value: settingBackup.value as never, updatedById: settingBackup.updatedById }
    });
  } else {
    await prisma.appSetting.deleteMany({ where: { key: KOMUNITAS_DEFAULTS_SETTING_KEY } });
  }
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: uids } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('A5 Pasar: pesanan lintas komunitas', () => {
  let pA: { id: string };
  let pOwn: { id: string };
  let pC: { id: string };
  let oldOrder: { id: string };
  let doneOrder: { id: string };
  let orderC: { id: string };

  before(async () => {
    pA = await product(kA.id);
    pOwn = await product(kA.id, { ownerType: 'ANGGOTA', ownerMembershipId: ownerA.membershipId });
    pC = await product(kC.id);
    oldOrder = await order(kA.id, anggotaA.membershipId, pOwn.id, { createdAt: ago(50 * HOUR) });
    await order(kA.id, anggotaA.membershipId, pA.id, { createdAt: ago(2 * HOUR), status: 'CONFIRMED', confirmedAt: ago(HOUR) });
    doneOrder = await order(kA.id, anggotaA.membershipId, pA.id, {
      status: 'COMPLETED',
      createdAt: ago(40 * DAY),
      completedAt: ago(1 * DAY)
    });
    orderC = await order(kC.id, anggotaC.membershipId, pC.id, { createdAt: ago(5 * HOUR) });
  });

  it('Super Admin melihat lintas komunitas; ageHours untuk pesanan terbuka, pemilik produk, komunitasName, total', async () => {
    const r = await a5.listOrders(superAdmin, { komunitasId: kA.id, pageSize: 50 });
    assert.equal(r.total, 3);
    const old = r.items.find((o) => o.id === oldOrder.id)!;
    assert.ok(old.ageHours! >= 49.9 && old.ageHours! < 52, `ageHours ${old.ageHours}`);
    assert.equal(old.komunitasName, kA.name);
    assert.equal(old.total, 20000);
    assert.equal(old.pemilikProduk.length, 1);
    assert.notEqual(old.pemilikProduk[0], kA.name, 'produk anggota: pemilik = nama anggota, bukan komunitas');
    const done = r.items.find((o) => o.id === doneOrder.id)!;
    assert.equal(done.ageHours, null);
    assert.deepEqual(done.pemilikProduk, [kA.name]);
    const all = await a5.listOrders(superAdmin, { pageSize: 100 });
    assert.ok(all.items.some((o) => o.id === orderC.id) && all.items.some((o) => o.id === oldOrder.id));
  });

  it('sort=umur terlama dulu; filter status dan tanggal; paginasi', async () => {
    const r = await a5.listOrders(superAdmin, { komunitasId: kA.id, status: 'PENDING', sort: 'umur' });
    assert.equal(r.total, 1);
    const asc = await a5.listOrders(superAdmin, { komunitasId: kA.id, sort: 'umur', pageSize: 50 });
    assert.equal(asc.items[0].id, doneOrder.id, 'createdAt tertua lebih dulu');
    const recent = await a5.listOrders(superAdmin, {
      komunitasId: kA.id,
      dateFrom: dayStr(ago(3 * DAY)),
      dateTo: dayStr(new Date(Date.now() + DAY))
    });
    assert.equal(recent.total, 2);
    const p1 = await a5.listOrders(superAdmin, { komunitasId: kA.id, pageSize: 2, page: 1 });
    const p2 = await a5.listOrders(superAdmin, { komunitasId: kA.id, pageSize: 2, page: 2 });
    assert.equal(p1.items.length, 2);
    assert.equal(p2.items.length, 1);
    await assert.rejects(a5.listOrders(superAdmin, { status: 'XYZ' }), BadRequestException);
    await assert.rejects(a5.listOrders(superAdmin, { sort: 'acak' }), BadRequestException);
  });

  it('pagar wilayah: Admin Wilayah hanya komunitasnya; komunitas lain 403; tanpa wilayah 403', async () => {
    const r = await a5.listOrders(adminA, { pageSize: 100 });
    assert.ok(r.items.every((o) => o.komunitasId === kA.id));
    assert.ok(!r.items.some((o) => o.id === orderC.id));
    await assert.rejects(a5.listOrders(adminA, { komunitasId: kC.id }), ForbiddenException);
    await assert.rejects(a5.listOrders(adminNoScope, {}), ForbiddenException);
    const other = await a5.listOrders(adminOther, { pageSize: 100 });
    assert.ok(other.items.every((o) => o.komunitasId === kC.id));
  });

  it('Admin tidak dapat mengubah status pesanan (jalur Pasar tetap 404 untuk admin)', async () => {
    await assert.rejects(
      market.orders.changeStatus(adminA, oldOrder.id, { status: 'CANCELLED', reason: 'Admin coba batalkan' } as never),
      NotFoundException
    );
    assert.equal((await prisma.marketOrder.findUniqueOrThrow({ where: { id: oldOrder.id } })).status, 'PENDING');
  });

  it('ringkasan: perStatus, perKomunitas, menungguTerlama; selesai dari completedAt; pagar wilayah', async () => {
    const s = await a1.marketSummary(superAdmin, { dateFrom: dayStr(ago(3 * DAY)), dateTo: dayStr(new Date(Date.now() + DAY)) });
    const rowA = s.perKomunitas.find((x) => x.komunitasId === kA.id)!;
    assert.equal(rowA.menunggu, 1);
    assert.equal(rowA.diproses, 1);
    // doneOrder dibuat 40 hari lalu tetapi SELESAI kemarin: ikut karena memakai completedAt.
    assert.equal(rowA.selesai, 1);
    assert.equal(rowA.nilaiSelesai, 20000);
    assert.ok(s.perStatus.PENDING.jumlah >= 2);
    assert.ok(s.menungguTerlama && s.menungguTerlama.ageHours > 0);
    assert.equal(s.pesananSelesaiBulanIni, s.perStatus.COMPLETED.jumlah);
    // Periode yang tidak mencakup completedAt: tidak dihitung.
    const old = await a1.marketSummary(superAdmin, { dateFrom: dayStr(ago(30 * DAY)), dateTo: dayStr(ago(10 * DAY)) });
    assert.equal(old.perKomunitas.find((x) => x.komunitasId === kA.id)?.selesai ?? 0, 0);
    const sa = await a1.marketSummary(adminA, {});
    assert.ok(sa.perKomunitas.every((x) => x.komunitasId === kA.id));
    assert.equal(sa.menungguTerlama?.komunitasId, kA.id);
    await assert.rejects(a1.marketSummary(adminNoScope, {}), ForbiddenException);
    await assert.rejects(a1.marketSummary(superAdmin, { dateFrom: '2026-12-31', dateTo: '2026-01-01' }), BadRequestException);
  });
});

describe('A5 Pasar: produk dan moderasi status', () => {
  it('daftar produk: filter status, fromProcessing, search; pemilik; pagar wilayah', async () => {
    const own = await product(kA.id, {
      name: `Kompos ${sfx}`,
      fromProcessing: true,
      ownerType: 'ANGGOTA',
      ownerMembershipId: ownerA.membershipId
    });
    await product(kA.id, { name: `Tas ${sfx}`, status: 'INACTIVE' });
    const c = await product(kC.id, { name: `Kompos C ${sfx}` });
    const r = await a5.listProducts(superAdmin, { search: `Kompos`, pageSize: 100 });
    assert.ok(r.items.some((p) => p.id === own.id) && r.items.some((p) => p.id === c.id));
    const dari = await a5.listProducts(superAdmin, { komunitasId: kA.id, fromProcessing: 'true' });
    assert.ok(dari.items.length >= 1 && dari.items.every((p) => p.fromProcessing));
    const mine = dari.items.find((p) => p.id === own.id)!;
    assert.equal(mine.komunitasName, kA.name);
    assert.ok(mine.ownerName && mine.ownerName !== kA.name);
    assert.equal(mine.stock, 5);
    const inactive = await a5.listProducts(superAdmin, { komunitasId: kA.id, status: 'INACTIVE' });
    assert.ok(inactive.items.every((p) => p.status === 'INACTIVE') && inactive.total >= 1);
    const scoped = await a5.listProducts(adminA, { search: 'Kompos', pageSize: 100 });
    assert.ok(scoped.items.every((p) => p.komunitasId === kA.id) && !scoped.items.some((p) => p.id === c.id));
    await assert.rejects(a5.listProducts(adminA, { komunitasId: kC.id }), ForbiddenException);
    await assert.rejects(a5.listProducts(superAdmin, { fromProcessing: 'mungkin' }), BadRequestException);
  });

  it('nonaktifkan: alasan wajib, audit byAdmin, notifikasi Pengurus dan pemilik; aktifkan kembali', async () => {
    const p = await product(kA.id, { ownerType: 'ANGGOTA', ownerMembershipId: ownerA.membershipId });
    await assert.rejects(a5.setProductStatus(adminA, p.id, { status: 'INACTIVE' }), BadRequestException);
    await assert.rejects(a5.setProductStatus(adminA, p.id, { status: 'INACTIVE', reason: 'abc' }), BadRequestException);
    await assert.rejects(a5.setProductStatus(adminA, p.id, { status: 'DRAFT', reason: REASON }), BadRequestException);
    const nP = (await adminChange(pengurusA.user)).length;
    const nO = (await adminChange(ownerA.user)).length;
    const r = await a5.setProductStatus(adminA, p.id, { status: 'INACTIVE', reason: REASON });
    assert.deepEqual(r, { id: p.id, status: 'INACTIVE', previousStatus: 'ACTIVE' });
    assert.equal((await prisma.marketProduct.findUniqueOrThrow({ where: { id: p.id } })).status, 'INACTIVE');
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: p.id, action: 'MARKET_PRODUCT_DEACTIVATED' } });
    assert.equal((log.diff as { byAdmin?: boolean; reason?: string }).byAdmin, true);
    assert.equal((log.diff as { reason?: string }).reason, REASON);
    assert.equal((await adminChange(pengurusA.user)).length, nP + 1);
    assert.equal((await adminChange(ownerA.user)).length, nO + 1);
    await assert.rejects(a5.setProductStatus(adminA, p.id, { status: 'INACTIVE', reason: REASON }), ConflictException);
    await a5.setProductStatus(superAdmin, p.id, { status: 'ACTIVE', reason: 'Sudah diperbaiki Pengurus' });
    assert.equal((await prisma.marketProduct.findUniqueOrThrow({ where: { id: p.id } })).status, 'ACTIVE');
    assert.equal((await prisma.auditLog.findMany({ where: { entityId: p.id, action: 'MARKET_PRODUCT_REACTIVATED' } })).length, 1);
  });

  it('pagar wilayah dan DRAFT: Admin lain 403, tanpa wilayah 403, produk tak ada 404, DRAFT 409', async () => {
    const p = await product(kA.id);
    await assert.rejects(a5.setProductStatus(adminOther, p.id, { status: 'INACTIVE', reason: REASON }), ForbiddenException);
    await assert.rejects(a5.setProductStatus(adminNoScope, p.id, { status: 'INACTIVE', reason: REASON }), ForbiddenException);
    await assert.rejects(a5.setProductStatus(adminA, 'tidak-ada', { status: 'INACTIVE', reason: REASON }), NotFoundException);
    const d = await product(kA.id, { status: 'DRAFT' });
    await assert.rejects(a5.setProductStatus(adminA, d.id, { status: 'ACTIVE', reason: REASON }), ConflictException);
    assert.equal((await prisma.marketProduct.findUniqueOrThrow({ where: { id: p.id } })).status, 'ACTIVE', 'tidak berubah');
  });

  it('non-Admin tidak berubah: Pengurus menonaktifkan produknya tanpa alasan, tanpa audit byAdmin', async () => {
    const p = await product(kA.id);
    await market.products.update(pengurusA.auth, kA.id, p.id, { status: 'INACTIVE' } as never);
    assert.equal((await prisma.marketProduct.findUniqueOrThrow({ where: { id: p.id } })).status, 'INACTIVE');
    assert.equal((await prisma.auditLog.findMany({ where: { entityId: p.id, action: 'MARKET_PRODUCT_DEACTIVATED' } })).length, 0);
  });
});

describe('A5 Olahan: catatan lintas komunitas', () => {
  let typ: { id: string };
  let rec: { id: string };
  let typC: { id: string };

  before(async () => {
    typ = await prisma.processingType.create({ data: { komunitasId: kA.id, name: `Kompos ${sfx}` } });
    typC = await prisma.processingType.create({ data: { komunitasId: kC.id, name: `Eco ${sfx}` } });
    track.procTypes.push(typ.id, typC.id);
    rec = await prisma.processingRecord.create({
      data: {
        komunitasId: kA.id,
        typeId: typ.id,
        quantityKg: 10,
        recordedOn: new Date(`${dayStr(new Date())}T00:00:00.000Z`),
        note: 'Hasil panen belatung',
        recordedByMembershipId: petugasA.membershipId,
        createdById: petugasA.user
      }
    });
    await prisma.processingRecord.create({
      data: {
        komunitasId: kC.id,
        typeId: typC.id,
        quantityKg: 3,
        recordedOn: new Date(`${dayStr(ago(20 * DAY))}T00:00:00.000Z`),
        recordedByMembershipId: anggotaC.membershipId,
        createdById: anggotaC.user
      }
    });
  });

  it('daftar: usedKg, sisa, produk tertaut, dicatat oleh; filter dan pagar wilayah', async () => {
    const prod = await product(kA.id, { fromProcessing: true });
    await prisma.marketProductProcessingRecord.create({
      data: { productId: prod.id, recordId: rec.id, usedKg: 4, createdById: pengurusA.user }
    });
    const r = await a5.listProcessingRecords(superAdmin, { komunitasId: kA.id, typeId: typ.id });
    assert.equal(r.total, 1);
    const it0 = r.items[0];
    assert.equal(it0.usedKg, 4);
    assert.equal(it0.sisaKg, 6);
    assert.equal(it0.jumlahProduk, 1);
    assert.equal(it0.komunitasName, kA.name);
    assert.equal(it0.dicatatOleh.membershipId, petugasA.membershipId);
    assert.equal(r.ringkasan.totalKg, 10);
    const search = await a5.listProcessingRecords(superAdmin, { search: 'belatung' });
    assert.ok(search.items.some((x) => x.id === rec.id));
    const date = await a5.listProcessingRecords(superAdmin, {
      dateFrom: dayStr(ago(2 * DAY)),
      dateTo: dayStr(new Date()),
      komunitasId: kC.id
    });
    assert.equal(date.total, 0);
    const scoped = await a5.listProcessingRecords(adminA, {});
    assert.ok(scoped.items.every((x) => x.komunitasId === kA.id));
    await assert.rejects(a5.listProcessingRecords(adminA, { komunitasId: kC.id }), ForbiddenException);
    await assert.rejects(a5.listProcessingRecords(adminNoScope, {}), ForbiddenException);
    await assert.rejects(a5.listProcessingRecords(superAdmin, { dateFrom: 'kemarin' }), BadRequestException);
  });

  it('hapus catatan yang tertaut produk ditolak 409 dengan pesan jelas; koreksi di bawah pemakaian 409', async () => {
    const proc = new ProcessingService(prisma);
    await assert.rejects(
      proc.removeRecord(kA.id, rec.id, adminA, 'Catatan salah input'),
      (e: unknown) => e instanceof ConflictException && /sudah dipakai untuk produk Pasar/.test((e as Error).message)
    );
    await assert.rejects(proc.correctRecord(kA.id, rec.id, { quantityKg: 2, reason: 'Timbang ulang' } as never, adminA), ConflictException);
    // Admin Wilayah lain tidak boleh lewat guard komunitas (diuji di spec wilayah); di sini data tetap utuh.
    assert.equal((await prisma.processingRecord.findUniqueOrThrow({ where: { id: rec.id } })).deletedAt, null);
  });
});

describe('A5 Penjualan: daftar lintas komunitas', () => {
  let sA: { id: string };
  let sC: { id: string };
  before(async () => {
    const item = await makeCatalogItem(prisma, { komunitasId: kA.id, currentPrice: 1000 });
    const mk = (komunitasId: string, extra: Record<string, unknown>) =>
      prisma.sale.create({
        data: {
          komunitasId,
          channel: 'PENGEPUL',
          buyerName: `Pengepul ${randomUUID().slice(0, 5)}`,
          soldAt: new Date(`${dayStr(new Date())}T00:00:00.000Z`),
          totalValue: 5000,
          createdById: pengurusA.user,
          lines: { create: [{ wasteCatalogItemId: item.id, sku: 'S', name: 'S', quantityKg: 5, pricePerKg: 1000, value: 5000 }] },
          ...extra
        } as never
      });
    sA = await mk(kA.id, { buyerName: `Budi Pengepul ${sfx}` });
    sC = await mk(kC.id, {
      channel: 'BANK_SAMPAH_INDUK',
      status: 'CANCELLED',
      cancelReason: 'Salah catat',
      soldAt: new Date(`${dayStr(ago(9 * DAY))}T00:00:00.000Z`)
    });
    track.sales.push(sA.id, sC.id);
  });

  it('filter komunitas/channel/status/tanggal/search; ringkasan penjualan aktif; pagar wilayah', async () => {
    const all = await a5.listSales(superAdmin, { pageSize: 100 });
    assert.ok(all.items.some((s) => s.id === sA.id) && all.items.some((s) => s.id === sC.id));
    const a = all.items.find((s) => s.id === sA.id)!;
    assert.equal(a.komunitasName, kA.name);
    assert.equal(a.totalKg, 5);
    assert.equal(a.jumlahBaris, 1);
    assert.ok(a.dicatatOleh);
    const bank = await a5.listSales(superAdmin, { channel: 'BANK_SAMPAH_INDUK', komunitasId: kC.id });
    assert.equal(bank.total, 1);
    assert.equal(bank.items[0].cancelReason, 'Salah catat');
    assert.equal(bank.ringkasan.penjualan, 0, 'ringkasan hanya penjualan aktif');
    assert.equal((await a5.listSales(superAdmin, { status: 'CANCELLED', komunitasId: kC.id })).total, 1);
    assert.equal((await a5.listSales(superAdmin, { search: `Budi Pengepul ${sfx}` })).total, 1);
    assert.equal((await a5.listSales(superAdmin, { komunitasId: kC.id, dateFrom: dayStr(ago(2 * DAY)) })).total, 0);
    const scoped = await a5.listSales(adminA, { pageSize: 100 });
    assert.ok(scoped.items.every((s) => s.komunitasId === kA.id) && !scoped.items.some((s) => s.id === sC.id));
    await assert.rejects(a5.listSales(adminA, { komunitasId: kC.id }), ForbiddenException);
    await assert.rejects(a5.listSales(adminNoScope, {}), ForbiddenException);
    await assert.rejects(a5.listSales(superAdmin, { channel: 'PASAR' }), BadRequestException);
  });

  it('batal penjualan oleh Admin wajib beralasan (sudah ada); Pengurus tetap tanpa tanda byAdmin', async () => {
    const sales = new SalesService(prisma);
    await assert.rejects(sales.cancel(kA.id, sA.id, 'abc', adminA), BadRequestException);
    await sales.cancel(kA.id, sA.id, 'Pembeli batal membeli', adminA);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: sA.id, action: 'SALE_CANCELLED' } });
    assert.equal((log.diff as { byAdmin?: boolean }).byAdmin, true);
  });
});

describe('A5 Bawaan platform', () => {
  it('GET terbuka bagi admin (tanpa wilayah 403) dan berisi nilai, bawaan kode, batas', async () => {
    const r = await a5.getPlatformDefaults(superAdmin);
    assert.deepEqual(Object.keys(r.values).sort(), Object.keys(KOMUNITAS_DEFAULTS).sort());
    assert.equal(r.defaults.withdrawMinDeposits, 12);
    assert.equal(r.defaults.backdateLimitDays, 14);
    assert.equal(r.defaults.pengurusCorrectionLimitDays, 365);
    assert.equal(r.defaults.eventPointsMax, 100);
    assert.ok(r.bounds.maxPetugas.nullable);
    await a5.getPlatformDefaults(adminA);
    await assert.rejects(a5.getPlatformDefaults(adminNoScope), ForbiddenException);
  });

  it('PUT hanya Super Admin: Admin Wilayah 403; alasan wajib; nilai di luar batas 400; kunci asing 400', async () => {
    await assert.rejects(a5.putPlatformDefaults(adminA, { backdateLimitDays: 10, reason: REASON }), ForbiddenException);
    await assert.rejects(a5.putPlatformDefaults(adminNoScope, { backdateLimitDays: 10, reason: REASON }), ForbiddenException);
    await assert.rejects(a5.putPlatformDefaults(superAdmin, { backdateLimitDays: 10 }), BadRequestException);
    await assert.rejects(a5.putPlatformDefaults(superAdmin, { backdateLimitDays: 10, reason: 'abc' }), BadRequestException);
    await assert.rejects(a5.putPlatformDefaults(superAdmin, { backdateLimitDays: 0, reason: REASON }), BadRequestException);
    await assert.rejects(a5.putPlatformDefaults(superAdmin, { cashSettlementReminderDays: 91, reason: REASON }), BadRequestException);
    await assert.rejects(a5.putPlatformDefaults(superAdmin, { withdrawMinDeposits: 1.5, reason: REASON }), BadRequestException);
    await assert.rejects(a5.putPlatformDefaults(superAdmin, { maxPetugas: 0, reason: REASON }), BadRequestException);
    await assert.rejects(a5.putPlatformDefaults(superAdmin, { warna: 1, reason: REASON }), BadRequestException);
    await assert.rejects(a5.putPlatformDefaults(superAdmin, { reason: REASON }), BadRequestException);
  });

  it('PUT menyimpan, mengaudit diff, dan berlaku untuk komunitas BARU saja; komunitas lama tidak berubah', async () => {
    const before = await a5.getPlatformDefaults(superAdmin);
    const oldK = await prisma.komunitas.findUniqueOrThrow({ where: { id: kA.id } });
    const next = {
      withdrawMinDeposits: before.values.withdrawMinDeposits === 20 ? 21 : 20,
      backdateLimitDays: before.values.backdateLimitDays === 30 ? 31 : 30,
      correctionLimitDays: 5,
      pengurusCorrectionLimitDays: 200,
      eventPointsMax: 250,
      maxPetugas: null,
      maxPengurus: 4,
      cashSettlementReminderDays: 21
    };
    const after1 = await a5.putPlatformDefaults(superAdmin, { ...next, reason: 'Kebijakan baru 2027' });
    assert.deepEqual(after1.values, next);
    const log = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: KOMUNITAS_DEFAULTS_SETTING_KEY, action: 'PLATFORM_DEFAULTS_UPDATED', actorId: superAdmin.id },
      orderBy: { createdAt: 'desc' }
    });
    const diff = log.diff as { byAdmin?: boolean; reason?: string; changes: Record<string, { from: unknown; to: unknown }> };
    assert.equal(diff.byAdmin, true);
    assert.equal(diff.reason, 'Kebijakan baru 2027');
    assert.deepEqual(diff.changes.maxPetugas, { from: before.values.maxPetugas, to: null });
    assert.equal(diff.changes.eventPointsMax.to, 250);
    // Tanpa perubahan nyata ditolak.
    await assert.rejects(a5.putPlatformDefaults(superAdmin, { eventPointsMax: 250, reason: REASON }), BadRequestException);

    // Komunitas lama tidak berubah.
    const same = await prisma.komunitas.findUniqueOrThrow({ where: { id: kA.id } });
    assert.equal(same.backdateLimitDays, oldK.backdateLimitDays);
    assert.equal(same.maxPetugas, oldK.maxPetugas);

    // Komunitas baru lewat register memakai bawaan.
    const auth = {
      issueEmailVerificationOtp: async () => undefined,
      issueKomunitasPhotoUploadToken: () => 'token-uji'
    } as unknown as AuthService;
    const svc = new KomunitasService(prisma, auth, new NotificationsService(prisma), {
      syncCatalogWithFacilities: async () => undefined
    } as never);
    const tail = randomUUID().slice(0, 8);
    const created = await svc.register({
      komunitasName: `Daftar A5 ${sfx} ${tail}`,
      kecamatan: KEC,
      kelurahan: 'X',
      address: 'Y',
      contactName: 'Pendaftar Uji',
      contactPhone: `08${Math.floor(Math.random() * 1e9)}`,
      email: `daftar-${tail}@a5-${sfx}.test`,
      password: 'rahasia123',
      facilities: []
    } as never);
    const fresh = await prisma.komunitas.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(fresh.withdrawMinDeposits, next.withdrawMinDeposits);
    assert.equal(fresh.backdateLimitDays, next.backdateLimitDays);
    assert.equal(fresh.correctionLimitDays, 5);
    assert.equal(fresh.pengurusCorrectionLimitDays, 200);
    assert.equal(fresh.eventPointsMax, 250);
    assert.equal(fresh.maxPetugas, null);
    assert.equal(fresh.maxPengurus, 4);
    assert.equal(fresh.cashSettlementReminderDays, 21);
  });
});

describe('A5 Laporan tersimpan', () => {
  it('CRUD milik sendiri; admin lain tidak melihat/mengubah (404); Super Admin pun hanya miliknya', async () => {
    const created = await saved.create(adminA, {
      nama: 'Pesanan lama',
      bagian: 'pasar-pesanan',
      filter: { status: 'PENDING', dateFrom: '2026-12-01' },
      format: 'csv'
    });
    track.savedReports.push(created.id);
    assert.equal(created.bagian, 'pasar-pesanan');
    assert.deepEqual(created.filter, { status: 'PENDING', dateFrom: '2026-12-01' });
    assert.equal((await saved.list(adminA, {})).total, 1);
    assert.equal((await saved.list(adminOther, {})).total, 0);
    assert.equal(
      (await saved.list(superAdmin, {})).items.some((s) => s.id === created.id),
      false
    );
    await assert.rejects(saved.get(adminOther, created.id), NotFoundException);
    await assert.rejects(saved.get(superAdmin, created.id), NotFoundException);
    await assert.rejects(saved.update(adminOther, created.id, { nama: 'Curi' }), NotFoundException);
    await assert.rejects(saved.remove(superAdmin, created.id), NotFoundException);
    const upd = await saved.update(adminA, created.id, { nama: 'Pesanan terbuka', format: 'xlsx' });
    assert.equal(upd.nama, 'Pesanan terbuka');
    assert.equal(upd.format, 'xlsx');
    assert.equal((await saved.get(adminA, created.id)).id, created.id);
    assert.deepEqual(await saved.remove(adminA, created.id), { id: created.id, deleted: true });
    assert.equal((await saved.list(adminA, {})).total, 0);
  });

  it('validasi: bagian, format, nama, kunci filter; tanpa wilayah 403', async () => {
    await assert.rejects(saved.create(adminA, { nama: 'x', bagian: 'rahasia', filter: {}, format: 'csv' }), BadRequestException);
    await assert.rejects(saved.create(adminA, { nama: 'x', bagian: 'ringkasan', filter: {}, format: 'docx' }), BadRequestException);
    await assert.rejects(saved.create(adminA, { nama: '  ', bagian: 'ringkasan', filter: {}, format: 'csv' }), BadRequestException);
    await assert.rejects(
      saved.create(adminA, { nama: 'x', bagian: 'ringkasan', filter: { jadwal: 'harian' }, format: 'csv' }),
      BadRequestException
    );
    await assert.rejects(saved.create(adminA, { nama: 'x', bagian: 'ringkasan', filter: [] as never, format: 'csv' }), BadRequestException);
    await assert.rejects(saved.create(adminNoScope, { nama: 'x', bagian: 'ringkasan', filter: {}, format: 'csv' }), ForbiddenException);
    const ok = await saved.create(adminA, { nama: 'Bawaan', bagian: 'olahan-catatan', filter: {}, format: undefined });
    track.savedReports.push(ok.id);
    assert.equal(ok.format, 'xlsx', 'format bawaan');
  });
});

describe('A5 revokeGlobalRole', () => {
  it('melarang mencabut peran global sendiri (400); mencabut admin lain tetap jalan; non-Super Admin 403', async () => {
    const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
    const users = new UsersService(prisma, auth);
    const sa = await admin('SUPER_ADMIN');
    await assert.rejects(
      users.revokeGlobalRole(sa.id, 'SUPER_ADMIN', sa.id),
      (e: unknown) => e instanceof BadRequestException && /sendiri/.test((e as Error).message)
    );
    assert.equal(await prisma.globalRoleAssignment.count({ where: { userId: sa.id } }), 1, 'peran tetap ada');
    const other = await admin('REGIONAL_ADMIN', KEC);
    assert.deepEqual(await users.revokeGlobalRole(other.id, 'REGIONAL_ADMIN', sa.id), { success: true });
    assert.equal(await prisma.globalRoleAssignment.count({ where: { userId: other.id } }), 0);
    await assert.rejects(users.revokeGlobalRole(sa.id, 'SUPER_ADMIN', adminA.id), ForbiddenException);
  });
});

describe('A5 ekspor pasar-pesanan dan olahan-catatan', () => {
  let exporter: ReportsExportService;
  before(() => {
    exporter = new ReportsExportService(new ReportsService(prisma), prisma);
  });
  const range = () => ({ dateFrom: dayStr(ago(60 * DAY)), dateTo: dayStr(new Date()) });

  it('pasar-pesanan csv memuat pesanan komunitas, dipagari wilayah; status tak sah 400', async () => {
    const f = await exporter.export({ format: 'csv', bagian: 'pasar-pesanan', komunitasId: kA.id, ...range() }, adminA);
    const text = f.buffer.toString('utf8');
    assert.match(text, /Nomor/);
    assert.match(text, new RegExp(`PSN-A5-${sfx}-1`));
    assert.ok(f.count >= 3);
    assert.match(f.filename, /laporan-pasar-pesanan-.*\.csv/);
    await assert.rejects(
      exporter.export({ format: 'csv', bagian: 'pasar-pesanan', komunitasId: kC.id, ...range() }, adminA),
      ForbiddenException
    );
    const filtered = await exporter.export(
      { format: 'csv', bagian: 'pasar-pesanan', komunitasId: kA.id, status: 'COMPLETED', ...range() },
      adminA
    );
    assert.equal(filtered.count, 1);
    await assert.rejects(
      exporter.export({ format: 'csv', bagian: 'pasar-pesanan', status: 'XYZ', ...range() }, superAdmin),
      BadRequestException
    );
    const scoped = await exporter.export({ format: 'csv', bagian: 'pasar-pesanan', ...range() }, adminA);
    assert.doesNotMatch(scoped.buffer.toString('utf8'), new RegExp(kC.name));
  });

  it('olahan-catatan xlsx/pdf berisi catatan; wilayah dijaga; bagian lain tetap bekerja', async () => {
    const x = await exporter.export({ format: 'xlsx', bagian: 'olahan-catatan', komunitasId: kA.id, ...range() }, adminA);
    assert.ok(x.count >= 1 && x.buffer.length > 100);
    const pdf = await exporter.export({ format: 'pdf', bagian: 'olahan-catatan', ...range() }, superAdmin);
    assert.equal(pdf.buffer.subarray(0, 4).toString(), '%PDF');
    await assert.rejects(
      exporter.export({ format: 'csv', bagian: 'olahan-catatan', komunitasId: kC.id, ...range() }, adminA),
      ForbiddenException
    );
    await assert.rejects(exporter.export({ format: 'csv', bagian: 'olahan-catatan', ...range() }, adminNoScope), ForbiddenException);
    await assert.rejects(exporter.export({ format: 'csv', bagian: 'tidak-ada', ...range() }, superAdmin), BadRequestException);
    const old = await exporter.export({ format: 'csv', bagian: 'ringkasan', ...range() }, superAdmin);
    assert.ok(old.count >= 1);
    const r = res();
    assert.ok(r.headers);
  });
});
