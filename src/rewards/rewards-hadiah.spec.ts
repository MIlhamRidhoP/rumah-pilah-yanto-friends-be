/**
 * Keputusan tim No. 12: alur penukaran hadiah berbasis cara penyerahan (AMBIL_DI_KOMUNITAS, DIGITAL, PARTNER).
 * Suite test:hadiah — berjalan hanya ke rumahpilah_test dengan DATABASE_URL eksplisit.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { reopenLegacyRedemptions } from './reopen-legacy-redemptions';
import { RewardsService } from './rewards.service';

interface SentNotice {
  userId: string;
  type: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

let prisma: PrismaService;
let wallet: PointsWalletService;
let notices: SentNotice[];
let service: RewardsService;
const rewardIds: string[] = [];
const membershipIds: string[] = [];
const globalRoleUserIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  wallet = new PointsWalletService(prisma);
  notices = [];
  const fakeNotif = {
    notify: async (userId: string, type: string, title: string, body: string, data?: Record<string, unknown>) => {
      notices.push({ userId, type, title, body, data });
    }
  };
  service = new RewardsService(prisma, wallet, fakeNotif as never);
});

after(async () => {
  if (membershipIds.length > 0) {
    await prisma.pointsLedgerEntry.deleteMany({ where: { membershipId: { in: membershipIds } } });
  }
  if (rewardIds.length > 0) {
    const redIds = (await prisma.rewardRedemption.findMany({ where: { rewardId: { in: rewardIds } }, select: { id: true } })).map(
      (r) => r.id
    );
    if (redIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { entityType: 'RewardRedemption', entityId: { in: redIds } } });
    }
    await prisma.auditLog.deleteMany({ where: { entityType: 'RewardCatalogItem', entityId: { in: rewardIds } } });
    await prisma.rewardRedemption.deleteMany({ where: { rewardId: { in: rewardIds } } });
    await prisma.rewardCatalogItem.deleteMany({ where: { id: { in: rewardIds } } });
  }
  if (globalRoleUserIds.length > 0) {
    await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: globalRoleUserIds } } });
  }
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function setupActors() {
  const k1 = await makeKomunitas(prisma, 0, 'BOTH');
  const k2 = await makeKomunitas(prisma, 0, 'BOTH');

  const uAdmin = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: uAdmin.id, role: 'SUPER_ADMIN' } });
  globalRoleUserIds.push(uAdmin.id);

  const uPengurus1 = await makeUser(prisma);
  const mPengurus1 = await makeMembership(prisma, uPengurus1.id, k1.id, 'PENGURUS');

  const uPengurus2 = await makeUser(prisma);
  const mPengurus2 = await makeMembership(prisma, uPengurus2.id, k2.id, 'PENGURUS');

  const uPetugas1 = await makeUser(prisma);
  const mPetugas1 = await makeMembership(prisma, uPetugas1.id, k1.id, 'PETUGAS');

  const uWarga1 = await makeUser(prisma);
  const mWarga1 = await makeMembership(prisma, uWarga1.id, k1.id, 'ANGGOTA');
  membershipIds.push(mWarga1.id);
  await wallet.awardPoints(mWarga1.id, 10_000, 'Saldo awal uji hadiah');

  const uWarga2 = await makeUser(prisma);
  const mWarga2 = await makeMembership(prisma, uWarga2.id, k1.id, 'ANGGOTA');
  membershipIds.push(mWarga2.id);
  await wallet.awardPoints(mWarga2.id, 5_000, 'Saldo awal warga lain');

  return {
    k1,
    k2,
    uAdmin,
    uPengurus1,
    uPengurus2,
    uPetugas1,
    uWarga1,
    uWarga2,
    mWarga1,
    mWarga2,
    adminAuth: authUser(uAdmin.id, [], 'SUPER_ADMIN'),
    pengurus1Auth: authUser(uPengurus1.id, [{ membershipId: mPengurus1.id, komunitasId: k1.id, role: 'PENGURUS' }]),
    pengurus2Auth: authUser(uPengurus2.id, [{ membershipId: mPengurus2.id, komunitasId: k2.id, role: 'PENGURUS' }]),
    petugas1Auth: authUser(uPetugas1.id, [{ membershipId: mPetugas1.id, komunitasId: k1.id, role: 'PETUGAS' }]),
    warga1Auth: authUser(uWarga1.id, [{ membershipId: mWarga1.id, komunitasId: k1.id, role: 'ANGGOTA' }]),
    warga2Auth: authUser(uWarga2.id, [{ membershipId: mWarga2.id, komunitasId: k1.id, role: 'ANGGOTA' }])
  };
}

describe('No. 12: alur penukaran hadiah berbasis cara penyerahan', () => {
  it('semua_penukaran_baru_PENDING_dan_kategori_LAINNYA_DONASI_PULSA_aktif_tampil_dan_bisa_ditukar', async () => {
    const a = await setupActors();
    const s = randomUUID().slice(0, 6);

    const rLainnya = await service.create(
      {
        name: `Tumbler Sponsor ${s}`,
        category: 'LAINNYA' as never,
        fulfillmentMethod: 'AMBIL_DI_KOMUNITAS' as never,
        fulfillmentInfo: 'Ambil di posko hari Sabtu jam 09.00',
        provider: 'Bank Hijau Sponsor',
        costPoints: 300,
        stock: 5
      } as never,
      a.uAdmin.id
    );
    const rVoucher = await service.create(
      {
        name: `Voucher Digital ${s}`,
        category: 'VOUCHER',
        fulfillmentMethod: 'DIGITAL' as never,
        fulfillmentInfo: 'Kode dikirim maksimal 1x24 jam',
        provider: 'Mitra Digital',
        costPoints: 400,
        stock: 5
      } as never,
      a.uAdmin.id
    );
    const rDonasi = await service.create(
      {
        name: `Donasi Bibit ${s}`,
        category: 'DONASI',
        fulfillmentMethod: 'PARTNER' as never,
        fulfillmentInfo: 'Disalurkan partner setiap Jumat',
        provider: 'Yayasan Hijau',
        costPoints: 200,
        stock: 5
      } as never,
      a.uAdmin.id
    );
    const rPulsa = await service.create(
      {
        name: `Pulsa 10rb ${s}`,
        category: 'PULSA',
        fulfillmentMethod: 'DIGITAL' as never,
        costPoints: 250,
        stock: 5
      } as never,
      a.uAdmin.id
    );
    rewardIds.push(rLainnya.id, rVoucher.id, rDonasi.id, rPulsa.id);

    // B8: DONASI, PULSA, dan LAINNYA tampil di katalog warga bila aktif.
    const catalog = await service.findMany();
    const ids = new Set(catalog.map((c) => c.id));
    assert.ok(ids.has(rLainnya.id), 'LAINNYA wajib tampil');
    assert.ok(ids.has(rDonasi.id), 'DONASI wajib tampil (No. 79 dicabut)');
    assert.ok(ids.has(rPulsa.id), 'PULSA wajib tampil (No. 79 dicabut)');

    // B3: semua penukaran baru harus PENDING (tidak ada lagi INSTANT_CATEGORIES).
    const res1 = await service.redeem(rLainnya.id, a.mWarga1.id, a.warga1Auth);
    const res2 = await service.redeem(rVoucher.id, a.mWarga1.id, a.warga1Auth);
    const res3 = await service.redeem(rDonasi.id, a.mWarga1.id, a.warga1Auth);
    assert.equal(res1.status, 'PENDING');
    assert.equal(res2.status, 'PENDING');
    assert.equal(res3.status, 'PENDING');

    // B6: notifikasi penukaran baru dikirim ke pengurus komunitas (AMBIL_DI_KOMUNITAS) dan admin (DIGITAL/PARTNER).
    assert.ok(notices.some((n) => n.userId === a.uPengurus1.id && n.data?.redemptionId === res1.redemptionId));
    assert.ok(notices.some((n) => n.userId === a.uAdmin.id && n.data?.redemptionId === res2.redemptionId));
  });

  it('guard_wewenang_pengurus_komunitas_lain_petugas_dan_method_DIGITAL_PARTNER_ditolak_403', async () => {
    const a = await setupActors();
    const s = randomUUID().slice(0, 6);

    const rKom = await service.create(
      {
        name: `Sembako ${s}`,
        category: 'SEMBAKO',
        fulfillmentMethod: 'AMBIL_DI_KOMUNITAS' as never,
        costPoints: 200,
        stock: 3
      } as never,
      a.uAdmin.id
    );
    const rDig = await service.create(
      {
        name: `Kode ${s}`,
        category: 'VOUCHER',
        fulfillmentMethod: 'DIGITAL' as never,
        costPoints: 200,
        stock: 3
      } as never,
      a.uAdmin.id
    );
    const rPart = await service.create(
      {
        name: `Kirim Partner ${s}`,
        category: 'DONASI',
        fulfillmentMethod: 'PARTNER' as never,
        costPoints: 200,
        stock: 3
      } as never,
      a.uAdmin.id
    );
    rewardIds.push(rKom.id, rDig.id, rPart.id);

    const redKom = await service.redeem(rKom.id, a.mWarga1.id, a.warga1Auth);
    const redDig = await service.redeem(rDig.id, a.mWarga1.id, a.warga1Auth);
    const redPart = await service.redeem(rPart.id, a.mWarga1.id, a.warga1Auth);

    const svc = service as unknown as {
      findManagedRedemptions: (q: Record<string, unknown>, u: unknown) => Promise<{ items: { id: string }[] }>;
      fulfillRedemption: (id: string, dto: { deliveryNote?: string }, u: unknown) => Promise<unknown>;
      cancelRedemption: (id: string, dto: { reason?: string }, u: unknown) => Promise<unknown>;
    };

    // Petugas -> 403 untuk manage, fulfill, cancel.
    await assert.rejects(() => svc.findManagedRedemptions({}, a.petugas1Auth), ForbiddenException);
    await assert.rejects(() => svc.fulfillRedemption(redKom.redemptionId, {}, a.petugas1Auth), ForbiddenException);
    await assert.rejects(() => svc.cancelRedemption(redKom.redemptionId, { reason: 'tes' }, a.petugas1Auth), ForbiddenException);

    // Pengurus komunitas lain -> 403 untuk komunitas lain, fulfill, cancel.
    await assert.rejects(() => svc.findManagedRedemptions({ komunitasId: a.k1.id }, a.pengurus2Auth), ForbiddenException);
    await assert.rejects(() => svc.fulfillRedemption(redKom.redemptionId, {}, a.pengurus2Auth), ForbiddenException);
    await assert.rejects(() => svc.cancelRedemption(redKom.redemptionId, { reason: 'tes' }, a.pengurus2Auth), ForbiddenException);

    // Pengurus komunitas sendiri: tidak boleh memproses DIGITAL atau PARTNER, dan manage hanya melihat AMBIL_DI_KOMUNITAS.
    const managed = await svc.findManagedRedemptions({}, a.pengurus1Auth);
    const managedIds = managed.items.map((x) => x.id);
    assert.ok(managedIds.includes(redKom.redemptionId), 'pengurus melihat AMBIL_DI_KOMUNITAS komunitasnya');
    assert.ok(!managedIds.includes(redDig.redemptionId), 'pengurus tidak boleh melihat DIGITAL');
    assert.ok(!managedIds.includes(redPart.redemptionId), 'pengurus tidak boleh melihat PARTNER');

    await assert.rejects(() => svc.findManagedRedemptions({ method: 'DIGITAL' }, a.pengurus1Auth), ForbiddenException);
    await assert.rejects(() => svc.fulfillRedemption(redDig.redemptionId, { deliveryNote: 'ABC' }, a.pengurus1Auth), ForbiddenException);
    await assert.rejects(() => svc.fulfillRedemption(redPart.redemptionId, {}, a.pengurus1Auth), ForbiddenException);
    await assert.rejects(() => svc.cancelRedemption(redDig.redemptionId, { reason: 'tes' }, a.pengurus1Auth), ForbiddenException);
    await assert.rejects(() => svc.cancelRedemption(redPart.redemptionId, { reason: 'tes' }, a.pengurus1Auth), ForbiddenException);

    // DIGITAL tanpa deliveryNote ditolak 400 oleh admin.
    await assert.rejects(() => svc.fulfillRedemption(redDig.redemptionId, { deliveryNote: '   ' }, a.adminAuth), BadRequestException);

    // Warga lain tidak bisa membatalkan atau membaca penukaran milik warga1.
    await assert.rejects(() => svc.cancelRedemption(redKom.redemptionId, {}, a.warga2Auth), ForbiddenException);
    await assert.rejects(() => service.findRedemptions(a.mWarga1.id, a.warga2Auth), ForbiddenException);
  });

  it('fulfill_digital_deliveryNote_tidak_masuk_notifikasi_dan_FULFILLED_tidak_bisa_dibatalkan', async () => {
    const a = await setupActors();
    const s = randomUUID().slice(0, 6);
    const secretCode = `VOUCHER-RAHASIA-${s}`;

    const rDig = await service.create(
      {
        name: `Pulsa Rahasia ${s}`,
        category: 'PULSA',
        fulfillmentMethod: 'DIGITAL' as never,
        costPoints: 300,
        stock: 2
      } as never,
      a.uAdmin.id
    );
    rewardIds.push(rDig.id);

    const red = await service.redeem(rDig.id, a.mWarga1.id, a.warga1Auth);
    const svc = service as unknown as {
      fulfillRedemption: (
        id: string,
        dto: { deliveryNote?: string },
        u: unknown
      ) => Promise<{ status: string; deliveryNote: string | null }>;
      cancelRedemption: (id: string, dto: { reason?: string }, u: unknown) => Promise<unknown>;
    };

    notices.length = 0;
    const fulfilled = await svc.fulfillRedemption(red.redemptionId, { deliveryNote: secretCode }, a.adminAuth);
    assert.equal(fulfilled.status, 'FULFILLED');
    assert.equal(fulfilled.deliveryNote, secretCode);

    // B5: deliveryNote terlihat pemilik di GET /rewards/redemptions, TIDAK bocor di notifikasi, dan warga lain 403.
    const ownList = (await service.findRedemptions(a.mWarga1.id, a.warga1Auth)) as {
      items: { id: string; deliveryNote?: string | null; fulfillmentMethod?: string }[];
    };
    const foundOwn = ownList.items.find((x) => x.id === red.redemptionId);
    assert.equal(foundOwn?.deliveryNote, secretCode);
    assert.equal(foundOwn?.fulfillmentMethod, 'DIGITAL');

    const notifWarga = notices.find((n) => n.userId === a.uWarga1.id);
    assert.ok(notifWarga, 'warga menerima notifikasi saat FULFILLED');
    assert.ok(!notifWarga.body.includes(secretCode), 'deliveryNote tidak boleh masuk teks notifikasi');

    // B4: FULFILLED tidak bisa dibatalkan oleh warga maupun admin.
    await assert.rejects(() => svc.cancelRedemption(red.redemptionId, {}, a.warga1Auth), BadRequestException);
    await assert.rejects(() => svc.cancelRedemption(red.redemptionId, { reason: 'terlambat' }, a.adminAuth), BadRequestException);

    // B7: AuditLog pengiriman tercatat.
    const auditCount = await prisma.auditLog.count({
      where: { entityType: 'RewardRedemption', entityId: red.redemptionId, action: 'REWARD_REDEMPTION_SENT' }
    });
    assert.equal(auditCount, 1);
  });

  it('klik_ganda_fulfill_atau_cancel_atomik_dan_batal_mengembalikan_poin_tepat_sekali_serta_stok_plus_1', async () => {
    const a = await setupActors();
    const s = randomUUID().slice(0, 6);

    const rKom = await service.create(
      {
        name: `Beras Uji ${s}`,
        category: 'SEMBAKO',
        fulfillmentMethod: 'AMBIL_DI_KOMUNITAS' as never,
        costPoints: 500,
        stock: 2
      } as never,
      a.uAdmin.id
    );
    rewardIds.push(rKom.id);

    const svc = service as unknown as {
      fulfillRedemption: (id: string, dto: { deliveryNote?: string }, u: unknown) => Promise<unknown>;
      cancelRedemption: (id: string, dto: { reason?: string }, u: unknown) => Promise<unknown>;
    };

    // 1. Klik ganda cancel serentak -> hanya satu berhasil, poin kembali tepat sekali (+500), stok kembali +1.
    const balBefore = (await wallet.getBalance(a.mWarga1.id)).balance;
    const red1 = await service.redeem(rKom.id, a.mWarga1.id, a.warga1Auth);
    assert.equal((await wallet.getBalance(a.mWarga1.id)).balance, balBefore - 500);
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: rKom.id } })).stock, 1);

    const cancelRace = await Promise.allSettled([
      svc.cancelRedemption(red1.redemptionId, { reason: 'Berubah pikiran' }, a.warga1Auth),
      svc.cancelRedemption(red1.redemptionId, { reason: 'Klik kedua' }, a.warga1Auth),
      svc.cancelRedemption(red1.redemptionId, { reason: 'Dari pengurus' }, a.pengurus1Auth)
    ]);
    assert.equal(cancelRace.filter((r) => r.status === 'fulfilled').length, 1, 'hanya satu batal yang boleh berhasil');
    assert.equal((await wallet.getBalance(a.mWarga1.id)).balance, balBefore, 'poin kembali tepat sekali');
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: rKom.id } })).stock, 2, 'stok kembali +1');

    const refunds = await prisma.pointsLedgerEntry.findMany({
      where: { redemptionId: red1.redemptionId, type: 'ADJUST' }
    });
    assert.equal(refunds.length, 1, 'tepat satu baris ADJUST refund terkait redemptionId');
    assert.equal(refunds[0].points, 500);

    // 2. Pemroses membatalkan tanpa alasan ditolak 400; dengan alasan berhasil & kirim notifikasi berisi alasan.
    const red2 = await service.redeem(rKom.id, a.mWarga1.id, a.warga1Auth);
    await assert.rejects(() => svc.cancelRedemption(red2.redemptionId, { reason: '  ' }, a.pengurus1Auth), BadRequestException);

    notices.length = 0;
    await svc.cancelRedemption(red2.redemptionId, { reason: 'Stok fisik rusak di gudang' }, a.pengurus1Auth);
    assert.ok(
      notices.some((n) => n.userId === a.uWarga1.id && n.body.includes('Stok fisik rusak di gudang')),
      'notifikasi batal menyertakan alasan batal'
    );

    // 3. Klik ganda fulfill vs cancel serentak -> tepat satu yang menang!
    const red3 = await service.redeem(rKom.id, a.mWarga1.id, a.warga1Auth);
    const raceMixed = await Promise.allSettled([
      svc.fulfillRedemption(red3.redemptionId, {}, a.pengurus1Auth),
      svc.cancelRedemption(red3.redemptionId, { reason: 'Batal mendadak' }, a.warga1Auth)
    ]);
    assert.equal(raceMixed.filter((r) => r.status === 'fulfilled').length, 1, 'balapan fulfill vs cancel hanya satu berhasil');
  });

  it('bereskan_penukaran_lama_mengembalikan_DIGITAL_PARTNER_FULFILLED_tanpa_deliveryNote_ke_PENDING', async () => {
    const a = await setupActors();
    const s = randomUUID().slice(0, 6);
    const rDig = await service.create(
      { name: `Legacy Dig ${s}`, category: 'VOUCHER', fulfillmentMethod: 'DIGITAL', costPoints: 100, stock: 5 },
      a.uAdmin.id
    );
    const rKom = await service.create(
      { name: `Legacy Kom ${s}`, category: 'SEMBAKO', fulfillmentMethod: 'AMBIL_DI_KOMUNITAS', costPoints: 100, stock: 5 },
      a.uAdmin.id
    );
    rewardIds.push(rDig.id, rKom.id);

    const legacyTarget = await prisma.rewardRedemption.create({
      data: {
        membershipId: a.mWarga1.id,
        rewardId: rDig.id,
        pointsSpent: 100,
        status: 'FULFILLED',
        fulfilledAt: new Date(),
        deliveryNote: null
      }
    });
    const alreadyHasNote = await prisma.rewardRedemption.create({
      data: {
        membershipId: a.mWarga1.id,
        rewardId: rDig.id,
        pointsSpent: 100,
        status: 'FULFILLED',
        fulfilledAt: new Date(),
        deliveryNote: 'KODE-123'
      }
    });
    const komFulfilled = await prisma.rewardRedemption.create({
      data: {
        membershipId: a.mWarga1.id,
        rewardId: rKom.id,
        pointsSpent: 100,
        status: 'FULFILLED',
        fulfilledAt: new Date(),
        deliveryNote: null
      }
    });

    const dry = await reopenLegacyRedemptions(prisma, { apply: false });
    assert.ok(dry.items.some((i) => i.id === legacyTarget.id));
    assert.ok(!dry.items.some((i) => i.id === alreadyHasNote.id));
    assert.ok(!dry.items.some((i) => i.id === komFulfilled.id));
    assert.equal(dry.reopened, 0);

    const applied = await reopenLegacyRedemptions(prisma, { apply: true, actorId: a.uAdmin.id });
    assert.ok(applied.reopened >= 1);
    const afterTarget = await prisma.rewardRedemption.findUniqueOrThrow({ where: { id: legacyTarget.id } });
    assert.equal(afterTarget.status, 'PENDING');
    assert.equal(afterTarget.fulfilledAt, null);
    assert.equal(
      await prisma.auditLog.count({
        where: { entityType: 'RewardRedemption', entityId: legacyTarget.id, action: 'REWARD_REDEMPTION_REOPENED_LEGACY' }
      }),
      1
    );
  });
});
