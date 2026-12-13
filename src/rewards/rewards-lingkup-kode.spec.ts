/**
 * PWA Anggota 1.0: lingkup hadiah (global = Admin, per komunitas = Pengurus) dan kode penukaran.
 * Anggota hanya melihat/menukar hadiah global + hadiah komunitasnya; kode unik dibuat server; staf memverifikasi lewat kode.
 * Berjalan di rumahpilah_test. Jalankan: pnpm test:hadiah-lingkup (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { generateRedemptionCode, RewardsService } from './rewards.service';

let prisma: PrismaService;
let wallet: PointsWalletService;
let service: RewardsService;
const membershipIds: string[] = [];
const rewardIds: string[] = [];
const userIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  wallet = new PointsWalletService(prisma);
  service = new RewardsService(prisma, wallet, { notify: async () => undefined } as never);
});
after(async () => {
  await prisma.auditLog.deleteMany({ where: { entityId: { in: rewardIds } } });
  await prisma.pointsLedgerEntry.deleteMany({ where: { membershipId: { in: membershipIds } } });
  await prisma.rewardRedemption.deleteMany({ where: { rewardId: { in: rewardIds } } });
  await prisma.rewardCatalogItem.deleteMany({ where: { id: { in: rewardIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

const dto = (extra: Record<string, unknown> = {}) =>
  ({ name: `Hadiah ${randomUUID().slice(0, 6)}`, category: 'VOUCHER', costPoints: 500, stock: 5, ...extra }) as never;

async function komunitasDenganAnggota(points = 0) {
  const k = await makeKomunitas(prisma);
  const u = await makeUser(prisma);
  const m = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
  membershipIds.push(m.id);
  if (points > 0) await wallet.awardPoints(m.id, points, 'Saldo awal uji');
  const auth = authUser(u.id, [{ membershipId: m.id, komunitasId: k.id, role: 'ANGGOTA' }]);
  const up = await makeUser(prisma);
  const mp = await makeMembership(prisma, up.id, k.id, 'PENGURUS');
  const pengurus = authUser(up.id, [{ membershipId: mp.id, komunitasId: k.id, role: 'PENGURUS' }]);
  return { k, m, auth, pengurus };
}

async function superAdmin() {
  const u = await makeUser(prisma);
  userIds.push(u.id);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role: 'SUPER_ADMIN' } });
  return authUser(u.id, [], 'SUPER_ADMIN');
}

async function adminWilayah(scope: string) {
  const u = await makeUser(prisma);
  userIds.push(u.id);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role: 'REGIONAL_ADMIN', regionScope: scope } });
  return authUser(u.id, [], 'REGIONAL_ADMIN');
}

async function track<T extends { id: string }>(p: Promise<T>): Promise<T> {
  const r = await p;
  rewardIds.push(r.id);
  return r;
}

const rejects403 = (p: Promise<unknown>) => assert.rejects(p, ForbiddenException);

describe('lingkup hadiah: siapa boleh membuat', () => {
  it('admin_membuat_global_pengurus_membuat_komunitasnya_dan_ditolak_di_luar_itu', async () => {
    const a = await komunitasDenganAnggota();
    const b = await komunitasDenganAnggota();
    const admin = await superAdmin();

    const global = await track(service.create(dto(), admin.id, admin));
    assert.equal(global.komunitasId, null);
    const lokal = await track(service.create(dto({ komunitasId: a.k.id }), a.pengurus.id, a.pengurus));
    assert.equal(lokal.komunitasId, a.k.id);
    const adminLokal = await track(service.create(dto({ komunitasId: b.k.id }), admin.id, admin));
    assert.equal(adminLokal.komunitasId, b.k.id);

    await rejects403(service.create(dto(), a.pengurus.id, a.pengurus)); // Pengurus tidak membuat global
    await rejects403(service.create(dto({ komunitasId: b.k.id }), a.pengurus.id, a.pengurus)); // Pengurus komunitas lain
    await rejects403(service.create(dto({ komunitasId: a.k.id }), a.auth.id, a.auth)); // anggota biasa
    await assert.rejects(service.create(dto({ komunitasId: 'tidak-ada' }), admin.id, admin), NotFoundException);
  });

  it('ubah_dan_hapus_mengikuti_lingkup', async () => {
    const a = await komunitasDenganAnggota();
    const b = await komunitasDenganAnggota();
    const admin = await superAdmin();
    const global = await track(service.create(dto(), admin.id, admin));
    const lokal = await track(service.create(dto({ komunitasId: a.k.id }), a.pengurus.id, a.pengurus));

    assert.equal((await service.update(lokal.id, { costPoints: 900 }, a.pengurus.id, a.pengurus)).costPoints, 900);
    await rejects403(service.update(lokal.id, { costPoints: 1 }, b.pengurus.id, b.pengurus));
    await rejects403(service.update(global.id, { costPoints: 1 }, a.pengurus.id, a.pengurus));
    await rejects403(service.remove(global.id, a.pengurus.id, a.pengurus));
    await rejects403(service.remove(lokal.id, b.pengurus.id, b.pengurus));
    assert.deepEqual(await service.remove(lokal.id, a.pengurus.id, a.pengurus), { removed: true });
  });

  it('admin_wilayah_hanya_membuat_hadiah_komunitas_sewilayah_dan_tidak_membuat_global', async () => {
    const a = await komunitasDenganAnggota(); // kecamatan fixture = 'Uji'
    const sewilayah = await adminWilayah('Uji');
    const luar = await adminWilayah('Wilayah Lain');
    await track(service.create(dto({ komunitasId: a.k.id }), sewilayah.id, sewilayah));
    await rejects403(service.create(dto({ komunitasId: a.k.id }), luar.id, luar));
    await rejects403(service.create(dto(), sewilayah.id, sewilayah));
  });
});

describe('lingkup hadiah: siapa melihat dan menukar', () => {
  it('anggota_melihat_global_dan_komunitasnya_saja_tidak_komunitas_lain', async () => {
    const a = await komunitasDenganAnggota();
    const b = await komunitasDenganAnggota();
    const admin = await superAdmin();
    const global = await track(service.create(dto(), admin.id, admin));
    const lokalA = await track(service.create(dto({ komunitasId: a.k.id }), a.pengurus.id, a.pengurus));
    const lokalB = await track(service.create(dto({ komunitasId: b.k.id }), b.pengurus.id, b.pengurus));

    const lihat = async (u: typeof a.auth, kom?: string) => (await service.findMany(undefined, false, u, kom)).map((r) => r.id);
    const idsA = await lihat(a.auth);
    assert.ok(idsA.includes(global.id) && idsA.includes(lokalA.id) && !idsA.includes(lokalB.id));
    const idsB = await lihat(b.auth);
    assert.ok(idsB.includes(global.id) && idsB.includes(lokalB.id) && !idsB.includes(lokalA.id));

    // Lencana lingkup: scope + nama komunitas.
    const itemA = (await service.findMany(undefined, false, a.auth)).find((r) => r.id === lokalA.id);
    assert.equal(itemA?.scope, 'KOMUNITAS');
    assert.equal(itemA?.komunitasName, a.k.name);
    assert.equal((await service.findMany(undefined, false, a.auth)).find((r) => r.id === global.id)?.scope, 'GLOBAL');

    // Filter komunitasId: komunitas sendiri boleh; komunitas lain 403.
    assert.ok((await lihat(a.auth, a.k.id)).includes(lokalA.id));
    await rejects403(service.findMany(undefined, false, a.auth, b.k.id));

    // Detail satu hadiah: komunitas lain 404 (tidak membocorkan keberadaan).
    assert.equal((await service.findVisible(lokalA.id, a.auth)).id, lokalA.id);
    await assert.rejects(service.findVisible(lokalB.id, a.auth), NotFoundException);

    // Admin global melihat semua; Admin Wilayah luar wilayah tidak melihat hadiah komunitas itu.
    const semua = await lihat(admin);
    assert.ok(semua.includes(lokalA.id) && semua.includes(lokalB.id));
    const luar = await adminWilayah('Wilayah Lain');
    const idsLuar = await lihat(luar);
    assert.ok(idsLuar.includes(global.id) && !idsLuar.includes(lokalA.id));
  });

  it('menukar_hadiah_komunitas_lain_ditolak_403_tanpa_efek_dan_global_serta_milik_sendiri_boleh', async () => {
    const a = await komunitasDenganAnggota(3_000);
    const b = await komunitasDenganAnggota();
    const admin = await superAdmin();
    const global = await track(service.create(dto({ costPoints: 100 }), admin.id, admin));
    const lokalA = await track(service.create(dto({ komunitasId: a.k.id, costPoints: 200 }), a.pengurus.id, a.pengurus));
    const lokalB = await track(service.create(dto({ komunitasId: b.k.id, costPoints: 300 }), b.pengurus.id, b.pengurus));

    await rejects403(service.redeem(lokalB.id, a.m.id, a.auth));
    assert.equal((await wallet.getBalance(a.m.id)).balance, 3_000, 'poin utuh');
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: lokalB.id } })).stock, 5, 'stok utuh');
    assert.equal(await prisma.rewardRedemption.count({ where: { rewardId: lokalB.id } }), 0);

    assert.equal((await service.redeem(global.id, a.m.id, a.auth)).pointsSpent, 100);
    assert.equal((await service.redeem(lokalA.id, a.m.id, a.auth)).pointsSpent, 200);
    assert.equal((await wallet.getBalance(a.m.id)).balance, 2_700);
  });
});

describe('kode penukaran', () => {
  it('format_dan_keunikan_kode', () => {
    const codes = new Set(Array.from({ length: 500 }, () => generateRedemptionCode()));
    assert.equal(codes.size, 500);
    for (const c of codes) assert.match(c, /^TKR-[2-9A-HJKMNP-Z]{6}$/);
  });

  it('setiap_penukaran_punya_kode_unik_muncul_di_hasil_riwayat_dan_detail', async () => {
    const a = await komunitasDenganAnggota(5_000);
    const r = await track(service.create(dto({ komunitasId: a.k.id, costPoints: 100, stock: 10 }), a.pengurus.id, a.pengurus));
    const t1 = await service.redeem(r.id, a.m.id, a.auth);
    const t2 = await service.redeem(r.id, a.m.id, a.auth);
    assert.match(t1.code, /^TKR-/);
    assert.notEqual(t1.code, t2.code);

    const riwayat = await service.findRedemptions(a.m.id, a.auth);
    assert.deepEqual(new Set(riwayat.items.map((i) => i.code)), new Set([t1.code, t2.code]));
    const detail = await service.findRedemption(t1.redemptionId, a.auth);
    assert.equal(detail.code, t1.code);
    assert.equal(detail.status, 'PENDING');
    assert.equal(detail.reward.name, r.name);
  });

  it('detail_penukaran_orang_lain_ditolak_403', async () => {
    const a = await komunitasDenganAnggota(1_000);
    const lain = await komunitasDenganAnggota();
    const r = await track(service.create(dto({ komunitasId: a.k.id, costPoints: 100 }), a.pengurus.id, a.pengurus));
    const t = await service.redeem(r.id, a.m.id, a.auth);
    await rejects403(service.findRedemption(t.redemptionId, lain.auth));
    await rejects403(service.findRedemption(t.redemptionId, lain.pengurus));
    assert.equal((await service.findRedemption(t.redemptionId, a.pengurus)).id, t.redemptionId);
  });

  it('staf_memverifikasi_kode_lalu_menandai_diambil_pengurus_komunitas_lain_ditolak', async () => {
    const a = await komunitasDenganAnggota(1_000);
    const b = await komunitasDenganAnggota();
    const r = await track(service.create(dto({ komunitasId: a.k.id, costPoints: 100 }), a.pengurus.id, a.pengurus));
    const t = await service.redeem(r.id, a.m.id, a.auth);

    const ditemukan = await service.findRedemptionByCode(t.code.toLowerCase(), a.pengurus);
    assert.equal(ditemukan.id, t.redemptionId);
    assert.equal(ditemukan.anggotaName.length > 0, true);
    await rejects403(service.findRedemptionByCode(t.code, b.pengurus));
    await rejects403(service.findRedemptionByCode(t.code, a.auth)); // anggota biasa bukan staf
    await assert.rejects(service.findRedemptionByCode('TKR-TIDAKADA', a.pengurus), NotFoundException);

    const selesai = await service.fulfillRedemption(ditemukan.id, {} as never, a.pengurus);
    assert.equal(selesai.status, 'FULFILLED');
    assert.equal(selesai.code, t.code);
  });
});
