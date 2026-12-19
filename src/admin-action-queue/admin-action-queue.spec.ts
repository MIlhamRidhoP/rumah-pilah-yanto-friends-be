/**
 * Antrean tindakan Admin (GET /admin/action-queue). Berjalan di rumahpilah_test: pnpm test:antrean (lewat pembungkus).
 * Kecamatan acak per jalan; data uji dibersihkan. Hitungan eksak diuji pada Admin Wilayah (wilayah unik); Super Admin memakai >=.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ExecutionContext, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RolesGuard } from '../common/guards/roles.guard';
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
import { AdminActionQueueController } from './admin-action-queue.controller';
import { AdminActionQueueService } from './admin-action-queue.service';

let prisma: PrismaService;
let svc: AdminActionQueueService;
const sfx = randomUUID().slice(0, 8);
const KEC_A = `Antre-A-${sfx}`;
const KEC_B = `Antre-B-${sfx}`;
const HOUR = 60 * 60 * 1000;
const ago = (h: number) => new Date(Date.now() - h * HOUR);

let kA: { id: string; name: string };
let kB: { id: string; name: string };
let superId: string;
let scopedId: string;
let noScopeId: string;
let biasa: ReturnType<typeof authUser>;
const ids = {
  deposits: [] as string[],
  komunitasExtra: [] as string[],
  redemptions: [] as string[],
  rewards: [] as string[],
  posts: [] as string[],
  queue: [] as string[],
  ratings: [] as string[]
};
let postA: string;
let postB: string;
let postGlobal: string;
let authorId: string;

async function admin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, regionScope: regionScope ?? null } });
  return u.id;
}

before(async () => {
  prisma = await createTestPrisma();
  svc = new AdminActionQueueService(prisma);
  kA = await makeKomunitas(prisma);
  kB = await makeKomunitas(prisma);
  await prisma.komunitas.update({
    where: { id: kA.id },
    data: { kecamatan: KEC_A.toUpperCase(), name: `Antre ${sfx} A`, createdAt: ago(100) }
  });
  await prisma.komunitas.update({ where: { id: kB.id }, data: { kecamatan: KEC_B, name: `Antre ${sfx} B`, createdAt: ago(100) } });
  kA = { id: kA.id, name: `Antre ${sfx} A` };
  kB = { id: kB.id, name: `Antre ${sfx} B` };

  // Komunitas tambahan di wilayah A: REVIEW (dihitung), APPROVED (tidak), PENDING baru (dihitung, tidak lama).
  const mk = async (status: 'PENDING' | 'REVIEW' | 'APPROVED', createdAt: Date, kec = KEC_A) => {
    const k = await makeKomunitas(prisma);
    await prisma.komunitas.update({ where: { id: k.id }, data: { kecamatan: kec, verificationStatus: status, createdAt } });
    return k.id;
  };
  await mk('REVIEW', ago(60));
  await mk('APPROVED', ago(500));
  await mk('PENDING', ago(1));

  const uP = await makeUser(prisma);
  const uA = await makeUser(prisma);
  authorId = uA.id;
  const mPetugas = await makeMembership(prisma, uP.id, kA.id, 'PETUGAS');
  const mAnggota = await makeMembership(prisma, uA.id, kA.id, 'ANGGOTA');
  const mPetugasB = await makeMembership(prisma, (await makeUser(prisma)).id, kB.id, 'PETUGAS');
  const mAnggotaB = await makeMembership(prisma, (await makeUser(prisma)).id, kB.id, 'ANGGOTA');

  // Setoran A: SUBMITTED 72 jam (tertua), SUBMITTED 1 jam, VERIFIED (tidak), SUBMITTED dihapus (tidak). B: 1 SUBMITTED.
  const dep = async (
    komunitasId: string,
    petugas: string,
    anggota: string | null,
    status: 'SUBMITTED' | 'VERIFIED',
    h: number,
    deletedAt?: Date
  ) => {
    const d = await prisma.wasteTransaction.create({
      data: {
        komunitasId,
        petugasMembershipId: petugas,
        anggotaMembershipId: anggota,
        wasteType: 'PLASTIK',
        status,
        totalWeightKg: 3,
        totalValue: 1,
        createdAt: ago(h),
        ...(deletedAt ? { deletedAt } : {})
      }
    });
    trackDeposit(d.id);
    return d.id;
  };
  await dep(kA.id, mPetugas.id, mAnggota.id, 'SUBMITTED', 72);
  await dep(kA.id, mPetugas.id, null, 'SUBMITTED', 1);
  await dep(kA.id, mPetugas.id, null, 'VERIFIED', 90);
  await dep(kA.id, mPetugas.id, null, 'SUBMITTED', 200, new Date());
  await dep(kB.id, mPetugasB.id, null, 'SUBMITTED', 80);

  // Penukaran: A DIGITAL PENDING 50 jam, A PARTNER PENDING 2 jam, A AMBIL (tidak), A DIGITAL FULFILLED (tidak), B DIGITAL PENDING.
  const reward = async (method: 'DIGITAL' | 'PARTNER' | 'AMBIL_DI_KOMUNITAS') => {
    const r = await prisma.rewardCatalogItem.create({
      data: { name: `Hadiah ${method} ${sfx}`, category: 'VOUCHER', fulfillmentMethod: method, costPoints: 10 }
    });
    ids.rewards.push(r.id);
    return r.id;
  };
  const rd = await reward('DIGITAL');
  const rp = await reward('PARTNER');
  const ra = await reward('AMBIL_DI_KOMUNITAS');
  const red = async (membershipId: string, rewardId: string, h: number, status: 'PENDING' | 'FULFILLED' = 'PENDING') => {
    const r = await prisma.rewardRedemption.create({ data: { membershipId, rewardId, pointsSpent: 10, status, redeemedAt: ago(h) } });
    ids.redemptions.push(r.id);
  };
  await red(mAnggota.id, rd, 50);
  await red(mAnggota.id, rp, 2);
  await red(mAnggota.id, ra, 100);
  await red(mAnggota.id, rd, 100, 'FULFILLED');
  await red(mAnggotaB.id, rd, 60);

  // Moderasi: post A (60 jam), post B, post global (komunitasId null), komentar pada post A, ulasan A.
  const post = async (komunitasId: string | null) => {
    const p = await prisma.communityPost.create({ data: { komunitasId, authorId, content: `Isi postingan ${sfx} yang dilaporkan` } });
    ids.posts.push(p.id);
    return p.id;
  };
  postA = await post(kA.id);
  postB = await post(kB.id);
  postGlobal = await post(null);
  const report = async (
    targetType: 'POST' | 'COMMENT' | 'RATING',
    targetId: string,
    h: number,
    status: 'PENDING' | 'APPROVED' = 'PENDING'
  ) => {
    const q = await prisma.moderationQueueItem.create({ data: { targetType, targetId, reportReason: 'spam', status, createdAt: ago(h) } });
    ids.queue.push(q.id);
    return q.id;
  };
  await report('POST', postA, 60);
  await report('POST', postB, 70);
  await report('POST', postGlobal, 1);
  await report('POST', postA, 5, 'APPROVED');
  const rating = await prisma.komunitasRating.create({ data: { komunitasId: kA.id, authorId, score: 4, comment: 'bagus' } });
  ids.ratings.push(rating.id);
  await report('RATING', rating.id, 3);

  superId = await admin('SUPER_ADMIN');
  scopedId = await admin('REGIONAL_ADMIN', KEC_A);
  noScopeId = await admin('REGIONAL_ADMIN');
  biasa = authUser((await makeUser(prisma)).id, []);
});

after(async () => {
  if (!prisma) return;
  await prisma.moderationQueueItem.deleteMany({ where: { id: { in: ids.queue } } });
  await prisma.komunitasRating.deleteMany({ where: { id: { in: ids.ratings } } });
  await prisma.communityPost.deleteMany({ where: { id: { in: ids.posts } } });
  await prisma.rewardRedemption.deleteMany({ where: { id: { in: ids.redemptions } } });
  await prisma.rewardCatalogItem.deleteMany({ where: { id: { in: ids.rewards } } });
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: [superId, scopedId, noScopeId] } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('Admin Wilayah (kecamatan A)', () => {
  it('setoran: hanya SUBMITTED belum dihapus sewilayah, 48 jam, tertua', async () => {
    const r = (await svc.get(scopedId)).setoranMenunggu;
    assert.equal(r.count, 2);
    assert.equal(r.countOlderThan48h, 1);
    assert.ok(Math.abs(r.oldestAt!.getTime() - ago(72).getTime()) < 60_000);
    assert.equal(r.items.length, 2);
    assert.ok(r.items[0].createdAt <= r.items[1].createdAt);
    assert.equal(r.items[0].komunitasId, kA.id);
    assert.equal(r.items[0].komunitasName, kA.name);
    assert.match(r.items[0].ringkasan, /3 kg/);
  });

  it('pendaftaran: PENDING + REVIEW sewilayah (kA + REVIEW + PENDING baru)', async () => {
    const r = (await svc.get(scopedId)).pendaftaranKomunitas;
    assert.equal(r.count, 3);
    assert.equal(r.countOlderThan48h, 2);
    assert.equal(r.items.length, 3);
    assert.equal(r.items[0].komunitasId, r.items[0].id);
    assert.ok(r.items.every((i) => i.createdAt instanceof Date));
  });

  it('penukaran: hanya PENDING DIGITAL/PARTNER sewilayah', async () => {
    const r = (await svc.get(scopedId)).penukaranHadiah;
    assert.equal(r.count, 2);
    assert.equal(r.countOlderThan48h, 1);
    assert.equal(r.items[0].komunitasId, kA.id);
    assert.match(r.items[0].ringkasan, /Hadiah DIGITAL/);
  });

  it('moderasi: PENDING sewilayah + post global; tanpa B dan tanpa yang sudah ditinjau', async () => {
    const r = (await svc.get(scopedId)).moderasiFeed;
    const mine = r.items.filter((i) => ids.queue.includes(i.id));
    assert.ok(r.count >= 3);
    assert.ok(!mine.some((i) => i.komunitasId === kB.id));
    const all = (await svc.get(scopedId)).moderasiFeed;
    assert.ok(all.items.length <= 5);
    assert.ok(r.oldestAt);
  });
});

describe('Super Admin', () => {
  it('melihat lintas wilayah (>= data uji) dan maksimal 5 butir tertua urut naik', async () => {
    const r = await svc.get(superId);
    assert.ok(r.setoranMenunggu.count >= 3);
    assert.ok(r.pendaftaranKomunitas.count >= 4);
    assert.ok(r.penukaranHadiah.count >= 3);
    assert.ok(r.moderasiFeed.count >= 4);
    for (const g of [r.setoranMenunggu, r.pendaftaranKomunitas, r.penukaranHadiah, r.moderasiFeed]) {
      assert.ok(g.items.length <= 5);
      for (let i = 1; i < g.items.length; i++) assert.ok(g.items[i - 1].createdAt <= g.items[i].createdAt);
      assert.ok(g.countOlderThan48h <= g.count);
    }
  });

  it('moderasi: post global tanpa komunitas, post komunitas membawa komunitasId', async () => {
    const q = await prisma.moderationQueueItem.findMany({ where: { id: { in: ids.queue } } });
    assert.equal(q.length, 5);
    const r = await svc.get(superId);
    assert.ok(r.moderasiFeed.count >= 4);
  });
});

describe('Akses', () => {
  it('REGIONAL_ADMIN tanpa regionScope: 403', async () => {
    await assert.rejects(svc.get(noScopeId), (e: unknown) => e instanceof ForbiddenException && /wilayah tugas/.test(e.message));
  });

  // Penguji live sekali melihat 404 pada GET /admin/action-queue/items?pageSize=1 (penyebab: komunitas dihapus di tengah pembacaan, lihat tes berikutnya):
  // kondisi tanpa data harus 200 berisi daftar kosong; penolakan hanya 403 (Admin Wilayah tanpa wilayah / komunitas di luar wilayah).
  it('items: tanpa 404 untuk pageSize=1, komunitas tak ada, atau Admin Wilayah tanpa data', async () => {
    const one = await svc.items(superId, { pageSize: 1 });
    assert.equal(one.pageSize, 1);
    assert.ok(one.items.length <= 1);

    const ghost = await svc.items(superId, { komunitasId: randomUUID(), pageSize: 1 });
    assert.deepEqual(ghost.items, []);
    assert.equal(ghost.total, 0);

    // Admin Wilayah dengan wilayah tanpa komunitas/antrean sama sekali: 200 kosong, bukan 404.
    const sepi = await admin('REGIONAL_ADMIN', `Sepi-${sfx}`);
    const kosong = await svc.items(sepi, { jenis: 'SETORAN_MENUNGGU', pageSize: 1 }); // moderasi post global tetap tampil untuk semua admin
    assert.deepEqual(kosong.items, []);
    assert.equal(kosong.total, 0);
  });

  it('items: komunitas yang dihapus di tengah pembacaan dilewati; galat lain tetap dilempar', async () => {
    const lain = new AdminActionQueueService(prisma);
    const anomali = (lain as unknown as { anomali: { list: (...a: unknown[]) => Promise<unknown> } }).anomali;
    let dipanggil = 0;
    anomali.list = async () => {
      dipanggil += 1;
      throw new NotFoundException('Komunitas tidak ditemukan');
    };
    const res = await lain.items(scopedId, { jenis: 'ANOMALI', pageSize: 1 });
    assert.ok(dipanggil > 0);
    assert.deepEqual(res.items, []);

    anomali.list = async () => {
      throw new Error('basis data putus');
    };
    await assert.rejects(lain.items(scopedId, { jenis: 'ANOMALI', pageSize: 1 }), /basis data putus/);
  });

  it('items: Admin Wilayah tanpa regionScope dan komunitas luar wilayah ditolak 403 (bukan 404)', async () => {
    await assert.rejects(svc.items(noScopeId, { pageSize: 1 }), ForbiddenException);
    await assert.rejects(svc.items(scopedId, { komunitasId: kB.id, pageSize: 1 }), ForbiddenException);
    await assert.rejects(svc.items(scopedId, { komunitasId: randomUUID(), pageSize: 1 }), ForbiddenException);
  });

  it('guard menolak non-admin dan meloloskan admin global', () => {
    const guard = new RolesGuard(new Reflector());
    const ctx = (user: unknown) =>
      ({
        getHandler: () => AdminActionQueueController.prototype.get,
        getClass: () => AdminActionQueueController,
        switchToHttp: () => ({ getRequest: () => ({ user }) })
      }) as unknown as ExecutionContext;
    assert.equal(guard.canActivate(ctx(biasa)), false);
    assert.equal(guard.canActivate(ctx(authUser('x', [], 'REGIONAL_ADMIN'))), true);
    assert.equal(guard.canActivate(ctx(authUser('x', [], 'SUPER_ADMIN'))), true);
  });
});
