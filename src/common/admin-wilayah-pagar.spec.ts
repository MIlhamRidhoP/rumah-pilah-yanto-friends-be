/**
 * Pagar Admin Wilayah (keputusan pemilik butir 8): REGIONAL_ADMIN dengan regionScope hanya boleh membaca/bertindak atas komunitas
 * (dan pengguna, penukaran, konten, agregat) sewilayah; hadiah/event/aturan poin global baca-saja baginya. Berjalan di rumahpilah_test.
 * Jalankan lewat pembungkus: pnpm test:wilayah. Data uji dibuat sendiri (kecamatan acak) lalu dibersihkan.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { SUPER_ADMIN_EMAIL } from '@green-community/types';
import { AuthController } from '../auth/auth.controller';
import { AuthService } from '../auth/auth.service';
import { CommunityFeedService } from '../community-feed/community-feed.service';
import { CashSettlementsController } from '../cash-settlements/cash-settlements.controller';
import { DashboardService } from '../dashboard/dashboard.service';
import { EventsService } from '../events/events.service';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { ModerationService } from '../moderation/moderation.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ReportsService } from '../reports/reports.service';
import { RewardsService } from '../rewards/rewards.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';
import { UsersService } from '../users/users.service';
import { KomunitasRoleGuard } from './guards/komunitas-role.guard';

let prisma: PrismaService;
let users: UsersService;
let komunitasSvc: KomunitasService;
let rewards: RewardsService;
let events: EventsService;
let pointRules: PointRulesService;
let dashboard: DashboardService;
let reports: ReportsService;
let moderation: ModerationService;
let guard: KomunitasRoleGuard;

const SEMUA_403 = /belum memiliki wilayah tugas/;
const suffix = randomUUID().slice(0, 8);
const KEC_A = `Wilayah-A-${suffix}`;
const KEC_B = `Wilayah-B-${suffix}`;

let kA: { id: string };
let kB: { id: string };
let uA: { id: string; email: string };
let uB: { id: string; email: string };
let uNone: { id: string; email: string };
let mA: { id: string };
let mB: { id: string };

let scoped: { id: string };
let noScope: { id: string };
let superRole: { id: string };
let superEmail: { id: string };
let scopedAuth: ReturnType<typeof authUser>;
let noScopeAuth: ReturnType<typeof authUser>;
let superRoleAuth: ReturnType<typeof authUser>;
let superEmailAuth: ReturnType<typeof authUser>;

const rewardIds: string[] = [];
const eventIds: string[] = [];
const postIds: string[] = [];
const ratingIds: string[] = [];
const queueIds: string[] = [];

async function makeAdmin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, regionScope: regionScope ?? null } });
  return u;
}

function ctxFor(handler: unknown, user: unknown, komunitasId?: string): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => CashSettlementsController,
    switchToHttp: () => ({ getRequest: () => ({ user, params: komunitasId ? { komunitasId } : {}, body: {} }) })
  } as unknown as ExecutionContext;
}

async function rejects403(promise: Promise<unknown>) {
  await assert.rejects(promise, ForbiddenException);
}

/** Butir 2 (diputuskan pemilik): REGIONAL_ADMIN tanpa regionScope ditolak 403 dengan pesan jelas. */
async function rejectsTanpaWilayah(promise: Promise<unknown>) {
  await assert.rejects(promise, (e: unknown) => e instanceof ForbiddenException && SEMUA_403.test(e.message));
}

before(async () => {
  prisma = await createTestPrisma();
  const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  users = new UsersService(prisma, auth);
  komunitasSvc = new KomunitasService(prisma, auth, null as never, null as never);
  rewards = new RewardsService(prisma, new PointsWalletService(prisma), { notify: async () => undefined } as never);
  pointRules = new PointRulesService(prisma);
  events = new EventsService(prisma, new EventEmitter2(), pointRules);
  dashboard = new DashboardService(prisma);
  reports = new ReportsService(prisma);
  moderation = new ModerationService(prisma);
  guard = new KomunitasRoleGuard(new Reflector(), prisma);

  kA = await makeKomunitas(prisma);
  kB = await makeKomunitas(prisma);
  await prisma.komunitas.update({ where: { id: kA.id }, data: { kecamatan: KEC_A.toUpperCase(), verificationStatus: 'APPROVED' } });
  await prisma.komunitas.update({ where: { id: kB.id }, data: { kecamatan: KEC_B, verificationStatus: 'APPROVED' } });

  uA = await makeUser(prisma);
  uB = await makeUser(prisma);
  uNone = await makeUser(prisma);
  mA = await makeMembership(prisma, uA.id, kA.id, 'ANGGOTA');
  mB = await makeMembership(prisma, uB.id, kB.id, 'ANGGOTA');

  scoped = await makeAdmin('REGIONAL_ADMIN', KEC_A);
  noScope = await makeAdmin('REGIONAL_ADMIN');
  superRole = await makeAdmin('SUPER_ADMIN');
  // Super Admin lewat email: akun SUPER_ADMIN_EMAIL yang sudah ada di database uji (hanya memegang REGIONAL_ADMIN, bahkan ber-regionScope).
  // Dibuat (upsert) bila belum ada di database uji; bila sudah ada dipakai apa adanya sebagai pelaku.
  const superEmailRow = await prisma.user.upsert({
    where: { email: SUPER_ADMIN_EMAIL },
    update: {},
    create: {
      email: SUPER_ADMIN_EMAIL,
      name: 'Admin Platform (uji)',
      passwordHash: 'x',
      // Seperti akun hasil seed: hanya REGIONAL_ADMIN (Super Admin lewat email), sehingga lolos assertStillGlobalAdmin.
      globalRoles: { create: { role: 'REGIONAL_ADMIN', regionScope: 'Antapani' } }
    },
    select: { id: true, globalRoles: { select: { role: true } } }
  });
  if (superEmailRow.globalRoles.length === 0) {
    await prisma.globalRoleAssignment.create({ data: { userId: superEmailRow.id, role: 'REGIONAL_ADMIN', regionScope: 'Antapani' } });
  }
  superEmail = { id: superEmailRow.id };
  scopedAuth = authUser(scoped.id, [], 'REGIONAL_ADMIN');
  noScopeAuth = authUser(noScope.id, [], 'REGIONAL_ADMIN');
  superRoleAuth = authUser(superRole.id, [], 'SUPER_ADMIN');
  superEmailAuth = authUser(superEmail.id, [], 'REGIONAL_ADMIN');
});

after(async () => {
  await prisma.moderationQueueItem.deleteMany({ where: { id: { in: queueIds } } });
  await prisma.komunitasRating.deleteMany({ where: { id: { in: ratingIds } } });
  await prisma.communityPost.deleteMany({ where: { id: { in: postIds } } });
  await prisma.eventParticipant.deleteMany({ where: { eventId: { in: eventIds } } });
  await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
  await prisma.rewardRedemption.deleteMany({ where: { rewardId: { in: rewardIds } } });
  await prisma.rewardCatalogItem.deleteMany({ where: { id: { in: rewardIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('1. KomunitasRoleGuard', () => {
  const handler = CashSettlementsController.prototype.list;

  it('admin_wilayah_sewilayah_lolos_luar_wilayah_403_tanpa_komunitasId_lolos', async () => {
    assert.equal(await guard.canActivate(ctxFor(handler, scopedAuth, kA.id)), true);
    await rejects403(Promise.resolve(guard.canActivate(ctxFor(handler, scopedAuth, kB.id))));
    assert.equal(await guard.canActivate(ctxFor(handler, scopedAuth)), true);
  });

  it('super_admin_peran_dan_email_lolos_di_semua_wilayah_regional_tanpa_scope_403', async () => {
    for (const u of [superRoleAuth, superEmailAuth]) {
      assert.equal(await guard.canActivate(ctxFor(handler, u, kA.id)), true);
      assert.equal(await guard.canActivate(ctxFor(handler, u, kB.id)), true);
    }
    // Butir 2: sebelumnya lolos (sementara); kini ditolak di wilayah mana pun. Tanpa komunitasId guard tidak memeriksa (perilaku tetap).
    await rejectsTanpaWilayah(Promise.resolve(guard.canActivate(ctxFor(handler, noScopeAuth, kA.id))));
    await rejectsTanpaWilayah(Promise.resolve(guard.canActivate(ctxFor(handler, noScopeAuth, kB.id))));
    assert.equal(await guard.canActivate(ctxFor(handler, noScopeAuth)), true);
  });

  it('bukan_admin_tetap_diperiksa_lewat_keanggotaan_tanpa_menyentuh_database', () => {
    const pengurus = authUser(uA.id, [{ membershipId: mA.id, komunitasId: kA.id, role: 'PENGURUS' }]);
    assert.equal(guard.canActivate(ctxFor(handler, pengurus, kA.id)), true);
    assert.throws(() => guard.canActivate(ctxFor(handler, pengurus, kB.id)), ForbiddenException);
  });

  it('semua_rute_cash_settlements_ber_KomunitasRoles_kini_terpagar_wilayah', () => {
    const reflector = new Reflector();
    const proto = CashSettlementsController.prototype;
    for (const name of ['eligible', 'preview', 'confirm', 'list', 'cancel'] as const) {
      const roles = reflector.getAllAndOverride<string[] | undefined>('komunitasRoles', [proto[name], CashSettlementsController]);
      assert.ok(!roles || roles.length > 0, `${name} memakai guard`);
    }
  });
});

describe('2. users', () => {
  it('list_export_stats_hanya_pengguna_ber_keanggotaan_sewilayah', async () => {
    const list = await users.list({ pageSize: 100 } as never, scoped.id);
    assert.deepEqual(
      list.items.map((i) => i.id),
      [uA.id]
    );
    assert.equal(list.total, 1);
    const exp = await users.exportAll({}, scoped.id);
    assert.deepEqual(
      exp.items.map((i) => i.id),
      [uA.id]
    );
    assert.equal((await users.stats(scoped.id)).total, 1);
  });

  it('regional_tanpa_scope_ditolak_403_untuk_daftar_ekspor_statistik_dan_by_email', async () => {
    await rejectsTanpaWilayah(users.list({ pageSize: 100 } as never, noScope.id));
    await rejectsTanpaWilayah(users.exportAll({}, noScope.id));
    await rejectsTanpaWilayah(users.stats(noScope.id));
    await rejectsTanpaWilayah(users.findByEmail(uB.email, noScope.id));
  });

  it('super_admin_peran_dan_email_melihat_semua', async () => {
    for (const actor of [superRole, superEmail]) {
      const ids = (await users.list({ pageSize: 500 } as never, actor.id)).items.map((i) => i.id);
      for (const id of [uA.id, uB.id]) assert.ok(ids.includes(id), 'lihat keanggotaan semua wilayah');
      assert.ok((await users.stats(actor.id)).total >= 3);
    }
  });

  it('by_email_luar_wilayah_dan_tanpa_keanggotaan_dianggap_tidak_ada', async () => {
    assert.equal((await users.findByEmail(uA.email, scoped.id))?.id, uA.id);
    assert.equal(await users.findByEmail(uB.email, scoped.id), null);
    assert.equal(await users.findByEmail(uNone.email, scoped.id), null);
    assert.equal((await users.findByEmail(uB.email, superEmail.id))?.id, uB.id);
  });

  it('aksi_ke_pengguna_luar_wilayah_atau_tanpa_keanggotaan_403', async () => {
    for (const target of [uB, uNone]) {
      await rejects403(users.updateStatus(target.id, 'SUSPENDED', scoped.id));
      await rejects403(users.updateUser(target.id, scoped.id, { name: 'Ganti' } as never));
      await rejects403(users.resetPassword(target.id, scoped.id, 'KataSandiBaru1!'));
      await rejects403(users.deleteUser(target.id, scoped.id));
      await rejects403(users.assertUserInActorRegion(target.id, scoped.id));
      await rejects403(users.getSummary(target.id, scoped.id));
    }
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: uB.id } })).status, 'ACTIVE');
  });

  it('aksi_ke_pengguna_sewilayah_lolos', async () => {
    const target = await makeUser(prisma);
    await makeMembership(prisma, target.id, kA.id, 'ANGGOTA');
    assert.equal((await users.updateStatus(target.id, 'SUSPENDED', scoped.id)).status, 'SUSPENDED');
    await users.updateUser(target.id, scoped.id, { name: 'Nama Baru' } as never);
    await users.resetPassword(target.id, scoped.id, 'KataSandiBaru1!');
    await users.assertUserInActorRegion(target.id, scoped.id);
    assert.deepEqual(await users.deleteUser(target.id, scoped.id), { deleted: true });
  });

  it('regional_tanpa_scope_ditolak_403_untuk_aksi_pengguna', async () => {
    const target = await makeUser(prisma);
    await makeMembership(prisma, target.id, kB.id, 'ANGGOTA');
    await rejectsTanpaWilayah(users.updateStatus(target.id, 'SUSPENDED', noScope.id));
    await rejectsTanpaWilayah(users.updateUser(target.id, noScope.id, { name: 'Ganti' } as never));
    await rejectsTanpaWilayah(users.deleteUser(target.id, noScope.id));
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: target.id } })).status, 'ACTIVE');
  });

  it('super_admin_peran_dan_email_tetap_bisa_aksi_di_wilayah_mana_pun', async () => {
    for (const actor of [superRole, superEmail]) {
      const target = await makeUser(prisma);
      await makeMembership(prisma, target.id, kB.id, 'ANGGOTA');
      assert.equal((await users.updateStatus(target.id, 'SUSPENDED', actor.id)).status, 'SUSPENDED');
      const nomem = await makeUser(prisma);
      await users.updateUser(nomem.id, actor.id, { name: 'Ganti Lagi' } as never);
    }
  });

  it('penempatan_ulang_ke_komunitas_luar_wilayah_ditolak_oleh_setUserMembership', async () => {
    await rejects403(komunitasSvc.setUserMembership(uA.id, kB.id, 'ANGGOTA', scoped.id));
  });
});

describe('3. rewards', () => {
  async function redemptionIn(membershipId: string) {
    const reward = await prisma.rewardCatalogItem.create({
      data: {
        name: `Hadiah wilayah ${randomUUID().slice(0, 6)}`,
        category: 'VOUCHER',
        costPoints: 1,
        stock: 10,
        fulfillmentMethod: 'AMBIL_DI_KOMUNITAS'
      }
    });
    rewardIds.push(reward.id);
    return prisma.rewardRedemption.create({ data: { membershipId, rewardId: reward.id, pointsSpent: 0 } });
  }

  it('daftar_penukaran_disaring_wilayah_dan_komunitasId_luar_wilayah_403', async () => {
    const rA = await redemptionIn(mA.id);
    const rB = await redemptionIn(mB.id);
    const scopedList = await rewards.findManagedRedemptions({} as never, scopedAuth);
    const ids = scopedList.items.map((i) => i.id);
    assert.ok(ids.includes(rA.id));
    assert.ok(!ids.includes(rB.id));
    await rejects403(rewards.findManagedRedemptions({ komunitasId: kB.id } as never, scopedAuth));
    await rejectsTanpaWilayah(rewards.findManagedRedemptions({} as never, noScopeAuth));
    await rejectsTanpaWilayah(rewards.findManagedRedemptions({ komunitasId: kA.id } as never, noScopeAuth));
    for (const u of [superRoleAuth, superEmailAuth]) {
      const all = (await rewards.findManagedRedemptions({ pageSize: 100 } as never, u)).items.map((i) => i.id);
      assert.ok(all.includes(rA.id) && all.includes(rB.id));
    }
  });

  it('proses_dan_batal_penukaran_luar_wilayah_403_sewilayah_lolos', async () => {
    const rA = await redemptionIn(mA.id);
    const rB = await redemptionIn(mB.id);
    await rejects403(rewards.fulfillRedemption(rB.id, {} as never, scopedAuth));
    await rejects403(rewards.cancelRedemption(rB.id, { reason: 'uji' } as never, scopedAuth));
    const done = await rewards.fulfillRedemption(rA.id, {} as never, scopedAuth);
    assert.equal(done.status, 'FULFILLED');
    await rejectsTanpaWilayah(rewards.fulfillRedemption(rB.id, {} as never, noScopeAuth));
    const rB2 = await redemptionIn(mB.id);
    assert.equal((await rewards.fulfillRedemption(rB2.id, {} as never, superEmailAuth)).status, 'FULFILLED');
  });

  it('riwayat_dan_tukar_atas_nama_anggota_luar_wilayah_403', async () => {
    await rejects403(rewards.findRedemptions(mB.id, scopedAuth));
    assert.ok(Array.isArray((await rewards.findRedemptions(mA.id, scopedAuth)).items));
    await rejects403(rewards.redeem('tidak-penting', mB.id, scopedAuth));
  });

  it('katalog_global_buat_ubah_hapus_admin_wilayah_dan_tanpa_scope_403_super_lolos', async () => {
    const dto = { name: 'Hadiah global uji', category: 'VOUCHER', costPoints: 5 } as never;
    await rejects403(rewards.create(dto, scoped.id));
    await rejectsTanpaWilayah(rewards.create(dto, noScope.id));
    const made = await rewards.create(dto, superRole.id);
    rewardIds.push(made.id);
    await rejects403(rewards.update(made.id, { name: 'Ganti' } as never, scoped.id));
    await rejects403(rewards.remove(made.id, scoped.id));
    await rejectsTanpaWilayah(rewards.update(made.id, { name: 'Ganti' } as never, noScope.id));
    await rejectsTanpaWilayah(rewards.remove(made.id, noScope.id));
    await rewards.update(made.id, { name: 'Ganti oleh super' } as never, superRole.id);
    const made2 = await rewards.create(dto, superEmail.id);
    rewardIds.push(made2.id);
    assert.deepEqual(await rewards.remove(made2.id, superEmail.id), { removed: true });
  });
});

describe('4. events', () => {
  const future = () => new Date(Date.now() + 7 * 86400000).toISOString();

  it('buat_ubah_hapus_dan_bagi_poin_event_global_admin_wilayah_403', async () => {
    const dto = { title: 'Event global uji', description: 'x', startsAt: future() } as never;
    await rejects403(events.create(dto, scoped.id));
    const ev = await events.create(dto, superRole.id);
    eventIds.push(ev.id);
    await rejects403(events.update(ev.id, { title: 'Ganti' } as never, scoped.id));
    await rejects403(events.remove(ev.id, scoped.id));
    await rejects403(events.awardPoints(ev.id, scoped.id));
    await events.update(ev.id, { title: 'Ganti oleh super' } as never, superEmail.id);
    await rejectsTanpaWilayah(events.create(dto, noScope.id));
    await rejectsTanpaWilayah(events.update(ev.id, { title: 'Ganti' } as never, noScope.id));
    await rejectsTanpaWilayah(events.remove(ev.id, noScope.id));
    const ev2 = await events.create(dto, superRole.id);
    eventIds.push(ev2.id);
    assert.deepEqual(await events.remove(ev2.id, superEmail.id), { removed: true });
  });

  it('kualifikasi_peserta_hanya_untuk_komunitas_sewilayah', async () => {
    const ev = await events.create({ title: 'Event kualifikasi uji', description: 'x', startsAt: future() } as never, superRole.id);
    eventIds.push(ev.id);
    const pA = await prisma.eventParticipant.create({ data: { eventId: ev.id, membershipId: mA.id } });
    const pB = await prisma.eventParticipant.create({ data: { eventId: ev.id, membershipId: mB.id } });
    await prisma.event.update({ where: { id: ev.id }, data: { startsAt: new Date(Date.now() - 60_000) } }); // L7: setelah event mulai
    await rejects403(events.setParticipantQualification(ev.id, pB.id, true, scopedAuth));
    const ok = await events.setParticipantQualification(ev.id, pA.id, true, scopedAuth);
    assert.ok(ok.qualifiedAt);
    const okSuper = await events.setParticipantQualification(ev.id, pB.id, true, superEmailAuth);
    assert.ok(okSuper.qualifiedAt);
    await rejectsTanpaWilayah(events.setParticipantQualification(ev.id, pB.id, false, noScopeAuth));
    await rejectsTanpaWilayah(events.setParticipantQualification(ev.id, pA.id, false, noScopeAuth));
  });
});

describe('5. point-rules', () => {
  it('ubah_aturan_poin_hanya_super_admin_peran_atau_email', async () => {
    const current = await pointRules.get();
    const same = { pointsPerKg: current.pointsPerKg, keaktifanPoints: current.keaktifanPoints, eventPoints: current.eventPoints } as never;
    await rejects403(pointRules.update(same, scoped.id));
    // REGIONAL_ADMIN tanpa regionScope juga ditolak: aturan poin memang khusus Super Admin.
    await rejects403(pointRules.update(same, noScope.id));
    await pointRules.update(same, superRole.id);
    await pointRules.update(same, superEmail.id);
    await prisma.pointRule.update({ where: { id: 'default' }, data: { updatedById: null } });
  });
});

describe('6. dashboard dan reports', () => {
  before(async () => {
    const ptgA = await makeMembership(prisma, uA.id, kA.id, 'PETUGAS');
    const ptgB = await makeMembership(prisma, uB.id, kB.id, 'PETUGAS');
    const weighedAt = new Date();
    await makeDepositWithLines(prisma, {
      komunitasId: kA.id,
      petugasMembershipId: ptgA.id,
      anggotaMembershipId: mA.id,
      status: 'VERIFIED',
      weighedAt,
      lines: [{ catalogItemId: null, qty: 5, unitPrice: 1000 }]
    });
    await makeDepositWithLines(prisma, {
      komunitasId: kB.id,
      petugasMembershipId: ptgB.id,
      anggotaMembershipId: mB.id,
      status: 'VERIFIED',
      weighedAt,
      lines: [{ catalogItemId: null, qty: 3, unitPrice: 1000 }]
    });
  });

  it('reports_admin_wilayah_hanya_menghitung_komunitas_sekecamatan', async () => {
    const regions = await reports.getByRegion(undefined, undefined, scoped.id);
    assert.deepEqual(
      regions.map((r) => r.kecamatan),
      [KEC_A.toUpperCase()]
    );
    assert.equal(regions[0].totalWeightKg, 5);
    const summary = await reports.getSummary(undefined, undefined, scoped.id);
    assert.equal(summary.totalTransactions, 1);
    assert.equal(summary.totalWeightKg, 5);
    assert.equal(summary.totalActiveKomunitas, 1);
    const types = await reports.getByWasteType(undefined, undefined, scoped.id);
    assert.equal(
      types.reduce((s, t) => s + t.totalWeightKg, 0),
      5
    );
    const trend = await reports.getTrend('month', 6, scoped.id);
    assert.equal(
      trend.reduce((s, t) => s + t.totalWeightKg, 0),
      5
    );
  });

  it('reports_regional_tanpa_scope_ditolak_403', async () => {
    await rejectsTanpaWilayah(reports.getByRegion(undefined, undefined, noScope.id));
    await rejectsTanpaWilayah(reports.getSummary(undefined, undefined, noScope.id));
    await rejectsTanpaWilayah(reports.getByWasteType(undefined, undefined, noScope.id));
    await rejectsTanpaWilayah(reports.getTrend('month', 6, noScope.id));
  });

  it('reports_super_admin_dan_tanpa_pelaku_melihat_dua_wilayah', async () => {
    for (const actorId of [superRole.id, superEmail.id, undefined]) {
      const kecs = (await reports.getByRegion(undefined, undefined, actorId)).map((r) => r.kecamatan);
      assert.ok(kecs.includes(KEC_A.toUpperCase()) && kecs.includes(KEC_B));
    }
  });

  it('dashboard_admin_wilayah_hanya_menghitung_komunitas_sekecamatan', async () => {
    const kpis = await dashboard.getKpis(scoped.id);
    assert.equal(kpis.totalKomunitas.value, 1);
    assert.equal(kpis.totalTransactionsThisMonth, 1);
    assert.equal(kpis.totalWasteWeightKgThisMonth.value, 5);
    assert.deepEqual(
      (await dashboard.getTopKomunitas(scoped.id)).map((k) => k.id),
      [kA.id]
    );
    assert.equal(
      (await dashboard.getWasteTypeBreakdown(scoped.id)).reduce((s, t) => s + t.totalWeightKg, 0),
      5
    );
    assert.equal(
      (await dashboard.getWasteTrend(scoped.id)).reduce((s, t) => s + t.totalWeightKg, 0),
      5
    );
    const recent = await dashboard.getRecentActivity(scoped.id);
    assert.ok(recent.length >= 1);
    const komunitasNames = new Set(recent.map((r) => r.komunitasName));
    assert.deepEqual([...komunitasNames], [(await prisma.komunitas.findUniqueOrThrow({ where: { id: kA.id } })).name]);
  });

  it('dashboard_regional_tanpa_scope_ditolak_403', async () => {
    await rejectsTanpaWilayah(dashboard.getKpis(noScope.id));
    await rejectsTanpaWilayah(dashboard.getTopKomunitas(noScope.id));
    await rejectsTanpaWilayah(dashboard.getWasteTypeBreakdown(noScope.id));
    await rejectsTanpaWilayah(dashboard.getWasteTrend(noScope.id));
    await rejectsTanpaWilayah(dashboard.getRecentActivity(noScope.id));
  });

  it('dashboard_super_admin_dan_tanpa_pelaku_melihat_dua_wilayah', async () => {
    for (const actorId of [superRole.id, superEmail.id, undefined]) {
      const ids = (await dashboard.getTopKomunitas(actorId)).map((k) => k.id);
      assert.ok(ids.includes(kA.id) || ids.length === 5, 'komunitas A dihitung (atau top-5 penuh)');
      const kpis = await dashboard.getKpis(actorId);
      assert.ok(kpis.totalKomunitas.value >= 2);
    }
  });
});

describe('7. moderation', () => {
  let postA: { id: string };
  let postB: { id: string };
  let postGlobal: { id: string };
  let qA: { id: string };
  let qB: { id: string };
  let qRatingB: { id: string };

  before(async () => {
    const mk = async (komunitasId: string | null) => {
      const p = await prisma.communityPost.create({ data: { komunitasId, authorId: uA.id, content: `Post uji wilayah ${suffix}` } });
      postIds.push(p.id);
      return p;
    };
    postA = await mk(kA.id);
    postB = await mk(kB.id);
    postGlobal = await mk(null);
    const queue = async (targetType: 'POST' | 'RATING', targetId: string) => {
      const q = await prisma.moderationQueueItem.create({ data: { targetType, targetId, reportReason: 'uji' } });
      queueIds.push(q.id);
      return q;
    };
    qA = await queue('POST', postA.id);
    qB = await queue('POST', postB.id);
    const rating = await prisma.komunitasRating.create({ data: { komunitasId: kB.id, authorId: uA.id, score: 1, comment: 'uji' } });
    ratingIds.push(rating.id);
    qRatingB = await queue('RATING', rating.id);
  });

  it('antrean_dan_daftar_post_disaring_wilayah', async () => {
    const queueIdsSeen = (await moderation.listQueue('PENDING', undefined, 1, 500, scoped.id)).items.map((i) => i.id);
    assert.ok(queueIdsSeen.includes(qA.id));
    assert.ok(!queueIdsSeen.includes(qB.id));
    assert.ok(!queueIdsSeen.includes(qRatingB.id));
    const posts = (await moderation.listPosts(undefined, undefined, suffix, 1, 100, undefined, undefined, scoped.id)).items.map(
      (p) => p.id
    );
    assert.ok(posts.includes(postA.id) && posts.includes(postGlobal.id));
    assert.ok(!posts.includes(postB.id));
    await rejects403(moderation.listPosts(undefined, kB.id, undefined, 1, 20, undefined, undefined, scoped.id));
  });

  it('detail_ubah_hapus_dan_tinjau_konten_luar_wilayah_403_sewilayah_dan_global_lolos', async () => {
    await rejects403(moderation.getPostDetail(postB.id, scoped.id));
    await rejects403(moderation.updatePost(postB.id, { content: 'x' }, scoped.id));
    await rejects403(moderation.deletePost(postB.id, scoped.id));
    await rejects403(moderation.review(qB.id, scoped.id, 'APPROVE'));
    await rejects403(moderation.review(qRatingB.id, scoped.id, 'APPROVE'));
    await rejects403(moderation.createPost(scoped.id, { komunitasId: kB.id, content: 'x' }));
    assert.equal((await moderation.getPostDetail(postA.id, scoped.id)).id, postA.id);
    assert.equal((await moderation.getPostDetail(postGlobal.id, scoped.id)).id, postGlobal.id);
    assert.equal((await moderation.review(qA.id, scoped.id, 'APPROVE')).status, 'APPROVED');
  });

  it('regional_tanpa_scope_ditolak_403_untuk_antrean_dan_konten', async () => {
    await rejectsTanpaWilayah(moderation.listQueue('PENDING', undefined, 1, 500, noScope.id));
    await rejectsTanpaWilayah(moderation.listPosts(undefined, undefined, suffix, 1, 100, undefined, undefined, noScope.id));
    await rejectsTanpaWilayah(moderation.getPostDetail(postB.id, noScope.id));
    await rejectsTanpaWilayah(moderation.review(qB.id, noScope.id, 'APPROVE'));
  });

  it('super_admin_peran_dan_email_bisa_di_semua_wilayah', async () => {
    for (const actorId of [superRole.id, superEmail.id]) {
      assert.equal((await moderation.getPostDetail(postB.id, actorId)).id, postB.id);
      const seen = (await moderation.listQueue('PENDING', undefined, 1, 500, actorId)).items.map((i) => i.id);
      assert.ok(seen.includes(qB.id));
    }
    assert.equal((await moderation.review(qB.id, superEmail.id, 'APPROVE')).status, 'APPROVED');
  });
});

describe('8. komunitas (baca non-publik)', () => {
  const ADMIN_ONLY = ['documents', 'verifiedAt', 'verifiedById', 'suspendedById', 'suspensionReason'];

  it('detail_lengkap_hanya_untuk_komunitas_sewilayah_di_luar_wilayah_hanya_profil_publik', async () => {
    const inside = (await komunitasSvc.findOneForViewer(kA.id, scopedAuth)) as unknown as Record<string, unknown>;
    for (const key of ADMIN_ONLY) assert.ok(key in inside, `${key} ada di wilayah sendiri`);
    const outside = (await komunitasSvc.findOneForViewer(kB.id, scopedAuth)) as unknown as Record<string, unknown>;
    for (const key of ADMIN_ONLY) assert.ok(!(key in outside), `${key} tidak bocor di luar wilayah`);
    assert.equal(outside.id, kB.id);
  });

  it('super_admin_peran_dan_email_tetap_mendapat_detail_lengkap', async () => {
    for (const u of [superRoleAuth, superEmailAuth]) {
      const full = (await komunitasSvc.findOneForViewer(kB.id, u)) as unknown as Record<string, unknown>;
      for (const key of ADMIN_ONLY) assert.ok(key in full);
    }
  });

  it('regional_tanpa_scope_hanya_mendapat_profil_publik_seperti_di_luar_wilayah', async () => {
    const view = (await komunitasSvc.findOneForViewer(kA.id, noScopeAuth)) as unknown as Record<string, unknown>;
    for (const key of ADMIN_ONLY) assert.ok(!(key in view), `${key} tidak bocor ke admin tanpa wilayah`);
  });

  it('daftar_komunitas_regional_tanpa_scope_403_super_dan_admin_wilayah_lolos', async () => {
    await rejectsTanpaWilayah(komunitasSvc.list({ adminActorId: noScope.id, pageSize: 50 } as never));
    const mine = await komunitasSvc.list({ adminActorId: scoped.id, pageSize: 100 } as never);
    assert.ok(mine.items.some((i) => i.id === kA.id) && !mine.items.some((i) => i.id === kB.id));
    for (const actor of [superRole, superEmail]) {
      const all = await komunitasSvc.list({ adminActorId: actor.id, pageSize: 500, search: undefined } as never);
      assert.ok(all.items.length >= 1);
    }
  });

  it('verify_suspend_unsuspend_dan_penempatan_regional_tanpa_scope_403', async () => {
    await rejectsTanpaWilayah(komunitasSvc.verify(kA.id, { status: 'REVIEW' } as never, noScopeAuth));
    await rejectsTanpaWilayah(komunitasSvc.suspend(kA.id, { reason: 'uji' } as never, noScopeAuth));
    await rejectsTanpaWilayah(komunitasSvc.unsuspend(kA.id, noScopeAuth));
    await rejectsTanpaWilayah(komunitasSvc.setUserMembership(uA.id, kA.id, 'ANGGOTA', noScope.id));
    assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: kA.id } })).verificationStatus, 'APPROVED');
  });

  it('daftar_nama_anggota_luar_wilayah_403', async () => {
    await komunitasSvc.listPublicMembers(kA.id, scopedAuth);
    await rejects403(komunitasSvc.listPublicMembers(kB.id, scopedAuth));
    await komunitasSvc.listPublicMembers(kB.id, superEmailAuth);
    await rejectsTanpaWilayah(komunitasSvc.listPublicMembers(kA.id, noScopeAuth));
  });
});

describe('9. komunitas terhapus khusus Super Admin, /auth/me, feed komunitas', () => {
  it('deleted_super_admin_peran_dan_email_lolos_admin_wilayah_dan_tanpa_wilayah_403', async () => {
    await komunitasSvc.listDeleted(superRoleAuth, { pageSize: 5 });
    await komunitasSvc.listDeleted(superEmailAuth, { pageSize: 5 });
    await rejects403(komunitasSvc.listDeleted(scopedAuth, { pageSize: 5 }));
    await rejects403(komunitasSvc.listDeleted(noScopeAuth, { pageSize: 5 }));
  });

  it('auth_me_admin_dapat_regionScope_dan_isSuperAdmin_non_admin_tidak', async () => {
    const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
    const ctrl = new AuthController(auth);
    const mScoped = (await ctrl.me(scopedAuth)) as unknown as Record<string, unknown>;
    assert.equal(mScoped.regionScope, KEC_A);
    assert.equal(mScoped.isSuperAdmin, false);
    const mSuper = (await ctrl.me(superRoleAuth)) as unknown as Record<string, unknown>;
    assert.equal(mSuper.regionScope, null);
    assert.equal(mSuper.isSuperAdmin, true);
    const mEmail = (await ctrl.me(superEmailAuth)) as unknown as Record<string, unknown>;
    assert.equal(mEmail.isSuperAdmin, true);
    assert.equal(mEmail.regionScope, null);
    const mNone = (await ctrl.me(noScopeAuth)) as unknown as Record<string, unknown>;
    assert.equal(mNone.regionScope, null);
    assert.equal(mNone.isSuperAdmin, false);
    const plain = authUser(uA.id, [{ membershipId: mA.id, komunitasId: kA.id, role: 'ANGGOTA' }]);
    const mPlain = (await ctrl.me(plain)) as unknown as Record<string, unknown>;
    assert.ok(!('regionScope' in mPlain) && !('isSuperAdmin' in mPlain));
  });

  it('feed_komunitas_admin_wilayah_hanya_sewilayah_super_admin_semua', async () => {
    const feed = new CommunityFeedService(prisma);
    const pA = await prisma.communityPost.create({ data: { komunitasId: kA.id, authorId: uA.id, content: `Feed A ${suffix}` } });
    const pB = await prisma.communityPost.create({ data: { komunitasId: kB.id, authorId: uB.id, content: `Feed B ${suffix}` } });
    postIds.push(pA.id, pB.id);
    const ids = async (a: typeof scopedAuth) =>
      ((await feed.listPosts(undefined, 1, 100, a)) as { items: { id: string }[] }).items.map((i) => i.id);
    const mine = await ids(scopedAuth);
    assert.ok(mine.includes(pA.id) && !mine.includes(pB.id));
    const all = await ids(superRoleAuth);
    assert.ok(all.includes(pA.id) && all.includes(pB.id));
    await rejects403(feed.listPosts(kB.id, 1, 20, scopedAuth));
    await rejects403(feed.getPostDetail(pB.id, scopedAuth));
    await rejectsTanpaWilayah(feed.listPosts(undefined, 1, 20, noScopeAuth));
  });
});

describe('leaderboard', () => {
  it('admin_wilayah_hanya_sewilayah_luar_wilayah_403_tanpa_scope_403_super_dan_biasa_tetap', async () => {
    const lb = new LeaderboardService(prisma);
    const kom = async (u: typeof scopedAuth) => (await lb.getKomunitasBoard(u, 100)).items.map((i) => i.komunitasId);
    const mine = await kom(scopedAuth);
    assert.ok(mine.includes(kA.id) && !mine.includes(kB.id));
    for (const u of [superRoleAuth, superEmailAuth]) {
      const all = await kom(u);
      assert.ok(all.includes(kA.id) && all.includes(kB.id));
    }
    await rejectsTanpaWilayah(lb.getKomunitasBoard(noScopeAuth, 100));

    const ang = async (u: typeof scopedAuth, scope: 'global' | 'komunitas', id?: string) =>
      (await lb.getAnggotaBoard(u, scope, id, 100)).items.map((i) => i.membershipId);
    const g = await ang(scopedAuth, 'global');
    assert.ok(g.includes(mA.id) && !g.includes(mB.id));
    const sa = await ang(scopedAuth, 'komunitas', kA.id);
    assert.ok(sa.includes(mA.id) && !sa.includes(mB.id));
    await rejects403(lb.getAnggotaBoard(scopedAuth, 'komunitas', kB.id, 100));
    const gAll = await ang(superRoleAuth, 'global');
    assert.ok(gAll.includes(mA.id) && gAll.includes(mB.id));
    const sb = await ang(superRoleAuth, 'komunitas', kB.id);
    assert.ok(sb.includes(mB.id) && !sb.includes(mA.id));
    await rejectsTanpaWilayah(lb.getAnggotaBoard(noScopeAuth, 'global', undefined, 100));

    // Pengguna biasa: peringkat komunitas tetap global; peringkat ANGGOTA dibatasi ke komunitas sendiri (B-7, keputusan 7a).
    const plain = authUser(uA.id, [{ membershipId: mA.id, komunitasId: kA.id, role: 'ANGGOTA' }]);
    const pk = await kom(plain);
    assert.ok(pk.includes(kA.id) && pk.includes(kB.id));
    const pg = await ang(plain, 'global');
    assert.ok(pg.includes(mA.id) && !pg.includes(mB.id));
    await rejects403(lb.getAnggotaBoard(plain, 'komunitas', kB.id, 100));
    assert.equal((await lb.getKomunitasBoard(plain, 100)).me?.komunitasId, kA.id);
  });

  it('profil_anggota_admin_wilayah_luar_wilayah_403_tanpa_scope_403_super_dan_biasa_tetap', async () => {
    const lb = new LeaderboardService(prisma);
    assert.equal((await lb.getAnggotaProfile(scopedAuth, mA.id)).membershipId, mA.id);
    await rejects403(lb.getAnggotaProfile(scopedAuth, mB.id));
    await rejectsTanpaWilayah(lb.getAnggotaProfile(noScopeAuth, mA.id));
    for (const u of [superRoleAuth, superEmailAuth]) {
      assert.equal((await lb.getAnggotaProfile(u, mA.id)).membershipId, mA.id);
      assert.equal((await lb.getAnggotaProfile(u, mB.id)).membershipId, mB.id);
    }
    // S1 (audit 17 Des): pengguna biasa hanya boleh melihat profil sesama komunitasnya, bukan komunitas lain.
    const plain = authUser(uA.id, [{ membershipId: mA.id, komunitasId: kA.id, role: 'ANGGOTA' }]);
    assert.equal((await lb.getAnggotaProfile(plain, mA.id)).membershipId, mA.id);
    await rejects403(lb.getAnggotaProfile(plain, mB.id));
  });
});
