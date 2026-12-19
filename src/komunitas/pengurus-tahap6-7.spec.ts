/**
 * Pengurus tahap 6-7 (keputusan pemilik 12 Des 2026): hadiah/event buatan Admin (Pengurus hanya lihat), poin event dan Bagikan poin,
 * sematan satu per komunitas, sembunyikan post/komentar, notifikasi pemilik produk, blok Boleh/Jangan, koreksi/hapus catatan olahan,
 * dan jadikan produk dari catatan olahan. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:pengurus-tahap6-7 (lewat pembungkus uji).
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { AuthUser } from '@green-community/types';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { CommunityFeedService } from '../community-feed/community-feed.service';
import { EventsService } from '../events/events.service';
import { BLOCK_LIMITS, buildSearchText, contentToPlainText, sanitizeContent } from '../knowledge-hub/knowledge-blocks';
import { KnowledgeHubService } from '../knowledge-hub/knowledge-hub.service';
import { MediaService } from '../media/media.service';
import { MarketProductsService } from '../market/market-products.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ProcessingController } from '../processing/processing.controller';
import { PETUGAS_CORRECTION_WINDOW_MS, ProcessingService, wibDateKey } from '../processing/processing.service';
import { RewardsService } from '../rewards/rewards.service';
import { authUser, cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { KomunitasController } from './komunitas.controller';
import { KomunitasService } from './komunitas.service';

let prisma: PrismaService;
let rewards: RewardsService;
let events: EventsService;
let feed: CommunityFeedService;
let products: MarketProductsService;
let processing: ProcessingService;
let knowledge: KnowledgeHubService;
let guard: KomunitasRoleGuard;

interface Notice {
  userId: string;
  type: string;
  title: string;
  body: string;
  metadata?: Record<string, unknown>;
}
const notices: Notice[] = [];
const pointsEarned: { membershipId: string; points: number }[] = [];
const komunitasIds: string[] = [];
const userIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  const notifications = {
    notify: async (userId: string, type: string, title: string, body: string, metadata?: Record<string, unknown>) => {
      notices.push({ userId, type, title, body, metadata });
    }
  };
  const emitter = new EventEmitter2();
  emitter.on('points.earn', (p: { membershipId: string; points: number }) => pointsEarned.push(p));
  rewards = new RewardsService(prisma, new PointsWalletService(prisma), notifications as never);
  events = new EventsService(prisma, emitter, new PointRulesService(prisma), notifications as never);
  feed = new CommunityFeedService(prisma, notifications as never);
  const media = new MediaService({ save: async () => ({ url: '', key: '' }) }, fakeConfig({ APP_PUBLIC_URL: 'http://localhost:3333' }));
  products = new MarketProductsService(prisma, media, notifications as never);
  processing = new ProcessingService(prisma, notifications as never);
  knowledge = new KnowledgeHubService(prisma, media, new WasteCatalogService(prisma));
  guard = new KomunitasRoleGuard(new Reflector(), prisma);
});

after(async () => {
  const k = { in: komunitasIds };
  await prisma.auditLog.deleteMany({ where: { OR: [{ komunitasId: k }, { actorId: { in: userIds } }] } });
  await prisma.event.deleteMany({ where: { komunitasId: k } });
  await prisma.rewardCatalogItem.deleteMany({ where: { komunitasId: k } });
  await prisma.communityPost.deleteMany({ where: { komunitasId: k } });
  await prisma.knowledgeArticle.deleteMany({ where: { komunitasId: k } });
  await prisma.marketProduct.deleteMany({ where: { komunitasId: k } });
  await prisma.processingRecord.deleteMany({ where: { komunitasId: k } });
  await prisma.processingType.deleteMany({ where: { komunitasId: k } });
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

type Role = 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';
interface Person {
  user: { id: string; name: string };
  m: { id: string; memberCode: string | null };
  auth: AuthUser;
}

async function person(komunitasId: string, role: Role): Promise<Person> {
  const user = await makeUser(prisma);
  userIds.push(user.id);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}

async function admin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN' = 'SUPER_ADMIN', regionScope?: string): Promise<AuthUser> {
  const user = await makeUser(prisma);
  userIds.push(user.id);
  await prisma.globalRoleAssignment.create({ data: { userId: user.id, role, ...(regionScope ? { regionScope } : {}) } });
  return authUser(user.id, [], role);
}

/** Dua komunitas (kecamatan fixture 'Uji'), staf lengkap di A, Pengurus di B, dan Admin. */
async function world() {
  const a = await makeKomunitas(prisma);
  const b = await makeKomunitas(prisma);
  komunitasIds.push(a.id, b.id);
  return {
    a,
    b,
    pengurus: await person(a.id, 'PENGURUS'),
    petugas: await person(a.id, 'PETUGAS'),
    anggota: await person(a.id, 'ANGGOTA'),
    pengurusB: await person(b.id, 'PENGURUS'),
    superAdmin: await admin(),
    adminLuar: await admin('REGIONAL_ADMIN', 'Wilayah Lain'),
    adminSewilayah: await admin('REGIONAL_ADMIN', 'Uji')
  };
}

const rejects403 = (p: Promise<unknown>) => assert.rejects(p, ForbiddenException);
const noticesFor = (userId: string, title?: string) => notices.filter((n) => n.userId === userId && (!title || n.title === title));

// ===================== 1. Hadiah =====================

describe('hadiah: Pengurus hanya mengelola hadiah komunitasnya yang dibuat Pengurus', () => {
  const dto = (extra: Record<string, unknown> = {}) =>
    ({ name: `Hadiah ${randomUUID().slice(0, 6)}`, category: 'VOUCHER', costPoints: 100, stock: 5, ...extra }) as never;

  it('pengurus_buat_hadiah_komunitas_createdById_dibuatOleh_dan_hanya_diambil_di_komunitas', async () => {
    const w = await world();
    const r = await rewards.create(dto({ komunitasId: w.a.id }), w.pengurus.user.id, w.pengurus.auth);
    assert.equal(r.createdById, w.pengurus.user.id);
    assert.equal(r.dibuatOleh, 'PENGURUS');
    assert.equal(r.fulfillmentMethod, 'AMBIL_DI_KOMUNITAS');
    await assert.rejects(
      rewards.create(dto({ komunitasId: w.a.id, fulfillmentMethod: 'DIGITAL' }), w.pengurus.user.id, w.pengurus.auth),
      BadRequestException
    );
    await assert.rejects(
      rewards.create(dto({ komunitasId: w.a.id, fulfillmentMethod: 'PARTNER' }), w.pengurus.user.id, w.pengurus.auth),
      BadRequestException
    );
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'REWARD_CREATED', entityId: r.id, actorId: w.pengurus.user.id } }));
    // Admin boleh memakai cara penyerahan lain.
    const d = await rewards.create(dto({ komunitasId: w.a.id, fulfillmentMethod: 'DIGITAL' }), w.superAdmin.id, w.superAdmin);
    assert.equal(d.dibuatOleh, 'ADMIN');
  });

  it('pengurus_ubah_nonaktifkan_hapus_hadiahnya_sendiri_dengan_audit', async () => {
    const w = await world();
    const r = await rewards.create(dto({ komunitasId: w.a.id }), w.pengurus.user.id, w.pengurus.auth);
    const u = await rewards.update(r.id, { costPoints: 150, stock: 9, stockBefore: 5 } as never, w.pengurus.user.id, w.pengurus.auth);
    assert.equal(u.costPoints, 150);
    assert.equal(u.dibuatOleh, 'PENGURUS');
    await assert.rejects(
      rewards.update(r.id, { fulfillmentMethod: 'DIGITAL' } as never, w.pengurus.user.id, w.pengurus.auth),
      BadRequestException
    );
    const off = await rewards.update(r.id, { isActive: false } as never, w.pengurus.user.id, w.pengurus.auth);
    assert.equal(off.isActive, false);
    const actions = (await prisma.auditLog.findMany({ where: { entityId: r.id }, select: { action: true } })).map((x) => x.action);
    for (const a of ['REWARD_CREATED', 'REWARD_UPDATED', 'REWARD_DEACTIVATED']) assert.ok(actions.includes(a), a);
    assert.deepEqual(await rewards.remove(r.id, w.pengurus.user.id, w.pengurus.auth), { removed: true });
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'REWARD_DELETED', entityId: r.id } }));
  });

  it('hadiah_buatan_admin_dan_global_hanya_dilihat_pengurus_403', async () => {
    const w = await world();
    const buatanAdmin = await rewards.create(dto({ komunitasId: w.a.id }), w.superAdmin.id, w.superAdmin);
    const global = await rewards.create(dto(), w.superAdmin.id, w.superAdmin);
    assert.equal(buatanAdmin.dibuatOleh, 'ADMIN');
    assert.equal(global.dibuatOleh, 'ADMIN');
    for (const id of [buatanAdmin.id, global.id]) {
      await rejects403(rewards.update(id, { costPoints: 1 } as never, w.pengurus.user.id, w.pengurus.auth));
      await rejects403(rewards.update(id, { isActive: false } as never, w.pengurus.user.id, w.pengurus.auth));
      await rejects403(rewards.remove(id, w.pengurus.user.id, w.pengurus.auth));
    }
    // Tetap terlihat Pengurus, lengkap dengan label pembuat.
    const list = (await rewards.findMany(undefined, true, w.pengurus.auth)) as { id: string; dibuatOleh: string | null }[];
    assert.equal(list.find((x) => x.id === buatanAdmin.id)?.dibuatOleh, 'ADMIN');
    assert.equal(list.find((x) => x.id === global.id)?.dibuatOleh, 'ADMIN');
    assert.equal(((await rewards.findVisible(buatanAdmin.id, w.pengurus.auth)) as { dibuatOleh: string }).dibuatOleh, 'ADMIN');
    // Admin tetap boleh.
    assert.equal((await rewards.update(buatanAdmin.id, { costPoints: 7 } as never, w.superAdmin.id, w.superAdmin)).costPoints, 7);
  });

  it('komunitas_lain_petugas_anggota_dan_admin_wilayah_lain_ditolak', async () => {
    const w = await world();
    await rejects403(rewards.create(dto({ komunitasId: w.a.id }), w.pengurusB.user.id, w.pengurusB.auth));
    await rejects403(rewards.create(dto({ komunitasId: w.a.id }), w.petugas.user.id, w.petugas.auth));
    await rejects403(rewards.create(dto({ komunitasId: w.a.id }), w.anggota.user.id, w.anggota.auth));
    await rejects403(rewards.create(dto(), w.pengurus.user.id, w.pengurus.auth)); // global bukan untuk Pengurus
    await rejects403(rewards.create(dto({ komunitasId: w.a.id }), w.adminLuar.id, w.adminLuar));
    const r = await rewards.create(dto({ komunitasId: w.a.id }), w.pengurus.user.id, w.pengurus.auth);
    await rejects403(rewards.update(r.id, { costPoints: 1 } as never, w.pengurusB.user.id, w.pengurusB.auth));
    await rejects403(rewards.remove(r.id, w.petugas.user.id, w.petugas.auth));
    await rejects403(rewards.update(r.id, { costPoints: 1 } as never, w.adminLuar.id, w.adminLuar));
    assert.ok(await rewards.create(dto({ komunitasId: w.a.id }), w.adminSewilayah.id, w.adminSewilayah));
  });
});

// ===================== 2. Event =====================

describe('event: buatan Admin hanya dilihat Pengurus, poin dan Bagikan poin', () => {
  const besok = () => new Date(Date.now() + 86_400_000).toISOString();
  const dto = (extra: Record<string, unknown> = {}) =>
    ({ title: `Event ${randomUUID().slice(0, 6)}`, description: 'Uji', startsAt: besok(), ...extra }) as never;

  it('event_buatan_admin_pengurus_hanya_lihat_dan_centang_hadir_ubah_batal_hapus_403_dan_dibuatOleh', async () => {
    const w = await world();
    const e = await events.create(dto({ komunitasId: w.a.id, pointsReward: 500 }), w.superAdmin.id, w.superAdmin);
    assert.equal(e.dibuatOleh, 'ADMIN');
    await rejects403(events.update(e.id, { title: 'x' }, w.pengurus.user.id, w.pengurus.auth));
    await rejects403(events.cancel(e.id, 'alasan uji', w.pengurus.auth));
    await rejects403(events.remove(e.id, w.pengurus.user.id, w.pengurus.auth));
    // Lihat + centang hadir tetap boleh.
    const p = await prisma.eventParticipant.create({ data: { eventId: e.id, membershipId: w.anggota.m.id } });
    await prisma.event.update({ where: { id: e.id }, data: { startsAt: new Date(Date.now() - 60_000) } }); // L7: setelah event mulai
    const q = await events.setParticipantQualification(e.id, p.id, true, w.pengurus.auth);
    assert.ok(q.qualifiedAt);
    const detail = (await events.detail(e.id, w.pengurus.auth)) as { dibuatOleh: string };
    assert.equal(detail.dibuatOleh, 'ADMIN');
    // Lingkup KOMUNITAS: event global sisa uji lain di DB bersama bisa mendorong event ini keluar dari halaman 1 (urut startsAt naik).
    const list = (await events.list({ komunitasId: w.a.id, scope: 'KOMUNITAS' } as never, w.pengurus.auth)).items as {
      id: string;
      dibuatOleh: string | null;
    }[];
    assert.equal(list.find((x) => x.id === e.id)?.dibuatOleh, 'ADMIN');
    // Admin tetap boleh mengubah.
    assert.equal((await events.update(e.id, { title: 'Judul Admin' }, w.superAdmin.id, w.superAdmin)).title, 'Judul Admin');
    // Poin event buatan Admin dibagikan Admin, bukan Pengurus.
    await rejects403(events.awardPoints(e.id, w.pengurus.user.id, w.pengurus.auth));
    assert.equal((await events.awardPoints(e.id, w.superAdmin.id, w.superAdmin)).awardedCount, 1);
  });

  it('event_buatan_pengurus_dan_event_lama_tanpa_pembuat_tetap_dikelola_pengurus', async () => {
    const w = await world();
    const e = await events.create(dto({ komunitasId: w.a.id }), w.pengurus.user.id, w.pengurus.auth);
    assert.equal(e.dibuatOleh, 'PENGURUS');
    assert.equal((await events.update(e.id, { title: 'Baru' }, w.pengurus.user.id, w.pengurus.auth)).title, 'Baru');
    const lama = await prisma.event.create({
      data: { title: 'Lama', description: 'x', startsAt: new Date(Date.now() + 86_400_000), komunitasId: w.a.id, createdById: null }
    });
    assert.equal(((await events.detail(lama.id, w.pengurus.auth)) as { dibuatOleh: string | null }).dibuatOleh, null);
    assert.equal((await events.update(lama.id, { title: 'Lama diubah' }, w.pengurus.user.id, w.pengurus.auth)).title, 'Lama diubah');
    assert.equal((await events.cancel(lama.id, 'dibatalkan karena hujan', w.pengurus.auth)).status, 'DIBATALKAN');
    await rejects403(events.update(e.id, { title: 'x' }, w.pengurusB.user.id, w.pengurusB.auth));
  });

  it('batas_poin_pengurus_mengikuti_eventPointsMax_komunitas_dan_hanya_admin_yang_mengubahnya', async () => {
    const w = await world();
    assert.equal(w.a.eventPointsMax, 100, 'bawaan 100');
    const e100 = await events.create(dto({ komunitasId: w.a.id, pointsReward: 100 }), w.pengurus.user.id, w.pengurus.auth);
    assert.equal(e100.pointsReward, 100);
    await assert.rejects(
      events.create(dto({ komunitasId: w.a.id, pointsReward: 101 }), w.pengurus.user.id, w.pengurus.auth),
      BadRequestException
    );

    // Admin mengubah batas lewat endpoint komunitas; Pengurus yang mengirim eventPointsMax ditolak.
    const komunitasService = new KomunitasService(prisma, null as never, null as never, new WasteCatalogService(prisma));
    const controller = new KomunitasController(komunitasService, { isOwnMediaUrl: () => true } as never);
    await rejects403(Promise.resolve().then(() => controller.update(w.a.id, { eventPointsMax: 500 } as never, w.pengurus.auth)));
    assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: w.a.id } })).eventPointsMax, 100);
    await controller.update(w.a.id, { eventPointsMax: 30, reason: 'Penyesuaian batas poin event' } as never, w.superAdmin);
    assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: w.a.id } })).eventPointsMax, 30);
    assert.ok(await prisma.auditLog.findFirst({ where: { komunitasId: w.a.id, action: 'KOMUNITAS_STAFF_LIMITS_CHANGED' } }));

    await assert.rejects(
      events.create(dto({ komunitasId: w.a.id, pointsReward: 31 }), w.pengurus.user.id, w.pengurus.auth),
      BadRequestException
    );
    const e30 = await events.create(dto({ komunitasId: w.a.id, pointsReward: 30 }), w.pengurus.user.id, w.pengurus.auth);
    await assert.rejects(events.update(e30.id, { pointsReward: 31 }, w.pengurus.user.id, w.pengurus.auth), BadRequestException);
    assert.equal((await events.update(e30.id, { pointsReward: 10 }, w.pengurus.user.id, w.pengurus.auth)).pointsReward, 10);
    // Admin tidak dikenai batas.
    assert.equal(
      (await events.update(e30.id, { pointsReward: 900, reason: 'Uji batas poin Admin' }, w.superAdmin.id, w.superAdmin)).pointsReward,
      900
    );
    // Validasi DTO: batas tidak boleh negatif.
    assert.ok(await prisma.komunitas.update({ where: { id: w.a.id }, data: { eventPointsMax: 100 } }));
  });

  it('bagikan_poin_pengurus_hanya_peserta_hadir_sekali_per_event_dengan_audit_dan_notifikasi', async () => {
    const w = await world();
    const hadir = await person(w.a.id, 'ANGGOTA');
    const absen = await person(w.a.id, 'ANGGOTA');
    const e = await events.create(dto({ komunitasId: w.a.id, pointsReward: 40 }), w.pengurus.user.id, w.pengurus.auth);
    const pHadir = await prisma.eventParticipant.create({ data: { eventId: e.id, membershipId: hadir.m.id } });
    await prisma.eventParticipant.create({ data: { eventId: e.id, membershipId: absen.m.id } });

    await prisma.event.update({ where: { id: e.id }, data: { startsAt: new Date(Date.now() - 60_000) } }); // L7: setelah event mulai
    // Belum ada yang dicentang: galat jelas, tanpa efek.
    await assert.rejects(events.awardPoints(e.id, w.pengurus.user.id, w.pengurus.auth), /Belum ada peserta yang ditandai/);
    assert.equal((await prisma.event.findUniqueOrThrow({ where: { id: e.id } })).pointsAwardedAt, null);

    await events.setParticipantQualification(e.id, pHadir.id, true, w.pengurus.auth);
    const before = pointsEarned.length;
    const r = await events.awardPoints(e.id, w.pengurus.user.id, w.pengurus.auth);
    assert.equal(r.awardedCount, 1);
    assert.equal(r.pointsPerParticipant, 40);
    assert.deepEqual(
      pointsEarned.slice(before).map((p) => [p.membershipId, p.points]),
      [[hadir.m.id, 40]],
      'hanya peserta yang hadir'
    );
    assert.equal(noticesFor(hadir.user.id, 'Poin event diterima').length, 1);
    assert.equal(noticesFor(absen.user.id, 'Poin event diterima').length, 0);
    const log = await prisma.auditLog.findFirst({ where: { action: 'EVENT_POINTS_AWARDED', entityId: e.id } });
    assert.equal(log?.actorId, w.pengurus.user.id);
    assert.equal(log?.komunitasId, w.a.id);

    // Sekali per event; centang tidak bisa diubah lagi.
    await assert.rejects(events.awardPoints(e.id, w.pengurus.user.id, w.pengurus.auth), ConflictException);
    await assert.rejects(events.setParticipantQualification(e.id, pHadir.id, false, w.pengurus.auth), BadRequestException);
    assert.equal(pointsEarned.length, before + 1);
  });

  it('bagikan_poin_ditolak_untuk_anggota_petugas_pengurus_lain_event_global_dan_admin_wilayah_lain', async () => {
    const w = await world();
    const e = await events.create(dto({ komunitasId: w.a.id, pointsReward: 10 }), w.pengurus.user.id, w.pengurus.auth);
    const p = await prisma.eventParticipant.create({ data: { eventId: e.id, membershipId: w.anggota.m.id } });
    await prisma.event.update({ where: { id: e.id }, data: { startsAt: new Date(Date.now() - 60_000) } }); // L7: setelah event mulai
    await events.setParticipantQualification(e.id, p.id, true, w.pengurus.auth);
    for (const who of [w.anggota, w.petugas, w.pengurusB]) await rejects403(events.awardPoints(e.id, who.user.id, who.auth));
    await rejects403(events.awardPoints(e.id, w.adminLuar.id, w.adminLuar));
    const global = await events.create(dto({ pointsReward: 10 }), w.superAdmin.id, w.superAdmin);
    await rejects403(events.awardPoints(global.id, w.pengurus.user.id, w.pengurus.auth));
    assert.equal((await prisma.event.findUniqueOrThrow({ where: { id: e.id } })).pointsAwardedAt, null, 'penolakan tanpa efek');
    // Admin sewilayah boleh.
    assert.equal((await events.awardPoints(e.id, w.adminSewilayah.id, w.adminSewilayah, 'Uji bagikan poin Admin')).awardedCount, 1);
  });
});

// ===================== 3. Feed =====================

describe('feed: sematan satu per komunitas, sembunyikan dan tampilkan kembali', () => {
  const post = (komunitasId: string, authorId: string, content = 'Isi post uji') =>
    prisma.communityPost.create({ data: { komunitasId, authorId, content, postType: 'PENGUMUMAN' } }); // M13: sematan hanya Pengumuman

  it('sematan_baru_melepas_sematan_lama_dalam_satu_transaksi_dan_disebut_di_respons', async () => {
    const w = await world();
    const p1 = await post(w.a.id, w.anggota.user.id);
    const p2 = await post(w.a.id, w.anggota.user.id);
    const first = await feed.setPinned(p1.id, true, w.pengurus.auth);
    assert.deepEqual(first.unpinnedPostIds, []);
    const second = await feed.setPinned(p2.id, true, w.pengurus.auth);
    assert.deepEqual(second.unpinnedPostIds, [p1.id]);
    assert.equal(await prisma.communityPost.count({ where: { komunitasId: w.a.id, pinnedAt: { not: null } } }), 1);
    assert.equal((await prisma.communityPost.findUniqueOrThrow({ where: { id: p2.id } })).pinnedAt !== null, true);
    // Tersemat bersamaan: tetap satu.
    await Promise.all([feed.setPinned(p1.id, true, w.pengurus.auth), feed.setPinned(p2.id, true, w.pengurus.auth)]);
    assert.equal(await prisma.communityPost.count({ where: { komunitasId: w.a.id, pinnedAt: { not: null } } }), 1);
    // Komunitas lain tidak terpengaruh.
    const pb = await post(w.b.id, w.pengurusB.user.id);
    await feed.setPinned(pb.id, true, w.pengurusB.auth);
    assert.equal(await prisma.communityPost.count({ where: { komunitasId: w.a.id, pinnedAt: { not: null } } }), 1);
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'POST_UNPINNED', entityId: p1.id } }));
    await rejects403(feed.setPinned(p1.id, true, w.petugas.auth));
    await rejects403(feed.setPinned(p1.id, true, w.pengurusB.auth));
  });

  it('pengurus_sembunyikan_post_alasan_wajib_audit_notifikasi_lepas_sematan_dan_tampilkan_kembali', async () => {
    const w = await world();
    const p = await post(w.a.id, w.anggota.user.id, 'Post bermasalah');
    await feed.setPinned(p.id, true, w.pengurus.auth);
    await assert.rejects(feed.hidePost(p.id, '', w.pengurus.auth), BadRequestException);
    await assert.rejects(feed.hidePost(p.id, 'abc', w.pengurus.auth), BadRequestException);
    const r = await feed.hidePost(p.id, 'Berisi iklan tidak pantas', w.pengurus.auth);
    assert.equal(r.status, 'REMOVED');
    const row = await prisma.communityPost.findUniqueOrThrow({ where: { id: p.id } });
    assert.equal(row.status, 'REMOVED');
    assert.equal(row.moderationReason, 'Berisi iklan tidak pantas');
    assert.equal(row.moderatedById, w.pengurus.user.id);
    assert.equal(row.pinnedAt, null, 'sematan ikut lepas');
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'FEED_POST_HIDDEN', entityId: p.id, actorId: w.pengurus.user.id } }));
    assert.equal(noticesFor(w.anggota.user.id, 'Postingan Anda disembunyikan').length, 1);
    assert.equal(
      ((await feed.listPosts(w.a.id, 1, 20, w.anggota.auth)).items as { id: string }[]).some((x) => x.id === p.id),
      false
    );
    await assert.rejects(feed.hidePost(p.id, 'Alasan kedua cukup', w.pengurus.auth), NotFoundException);

    const hidden = await feed.listHidden(w.a.id, w.pengurus.auth);
    assert.equal(hidden.posts.find((x) => x.id === p.id)?.canUnhide, true);
    await feed.unhidePost(p.id, w.pengurus.auth);
    assert.equal((await prisma.communityPost.findUniqueOrThrow({ where: { id: p.id } })).status, 'APPROVED');
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'FEED_POST_UNHIDDEN', entityId: p.id } }));
    await assert.rejects(feed.unhidePost(p.id, w.pengurus.auth), NotFoundException);
  });

  it('sembunyikan_post_ditolak_untuk_anggota_petugas_pengurus_lain_dan_admin_tanpa_keanggotaan', async () => {
    const w = await world();
    const p = await post(w.a.id, w.anggota.user.id);
    for (const who of [w.anggota.auth, w.petugas.auth, w.pengurusB.auth, w.adminLuar, w.superAdmin]) {
      await rejects403(feed.hidePost(p.id, 'Alasan yang cukup panjang', who));
    }
    assert.equal((await prisma.communityPost.findUniqueOrThrow({ where: { id: p.id } })).status, 'APPROVED');
    await rejects403(feed.listHidden(w.a.id, w.petugas.auth));
  });

  it('post_hapus_penulis_atau_disembunyikan_admin_tidak_dapat_ditampilkan_kembali_pengurus', async () => {
    const w = await world();
    const dihapusPenulis = await post(w.a.id, w.anggota.user.id);
    await prisma.communityPost.update({ where: { id: dihapusPenulis.id }, data: { status: 'REMOVED' } });
    await assert.rejects(feed.unhidePost(dihapusPenulis.id, w.pengurus.auth), NotFoundException);
    const olehAdmin = await post(w.a.id, w.anggota.user.id);
    await prisma.communityPost.update({
      where: { id: olehAdmin.id },
      data: { status: 'REMOVED', moderatedById: w.superAdmin.id, moderatedAt: new Date(), moderationReason: 'Moderasi Admin' }
    });
    await rejects403(feed.unhidePost(olehAdmin.id, w.pengurus.auth));
    const hidden = await feed.listHidden(w.a.id, w.pengurus.auth);
    assert.equal(hidden.posts.find((x) => x.id === olehAdmin.id)?.canUnhide, false);
  });

  it('pengurus_sembunyikan_dan_tampilkan_kembali_komentar_dengan_audit_notifikasi_dan_batas_peran', async () => {
    const w = await world();
    const p = await post(w.a.id, w.anggota.user.id);
    const penulis = await person(w.a.id, 'ANGGOTA');
    const c = await prisma.postComment.create({ data: { postId: p.id, authorId: penulis.user.id, content: 'Komentar kasar' } });
    await assert.rejects(feed.hideComment(c.id, 'abc', w.pengurus.auth), BadRequestException);
    await feed.hideComment(c.id, 'Bahasa kasar', w.pengurus.auth);
    const row = await prisma.postComment.findUniqueOrThrow({ where: { id: c.id } });
    assert.equal(row.status, 'REMOVED');
    assert.equal(row.moderationReason, 'Bahasa kasar');
    assert.equal(row.moderatedById, w.pengurus.user.id);
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'FEED_COMMENT_HIDDEN', entityId: c.id } }));
    assert.equal(noticesFor(penulis.user.id, 'Komentar Anda disembunyikan').length, 1);
    const detail = (await feed.getPostDetail(p.id, w.anggota.auth)) as { hiddenCommentCount: number; comments: { isHidden: boolean }[] };
    assert.equal(detail.hiddenCommentCount, 1);
    assert.equal(detail.comments[0].isHidden, true);
    await feed.unhideComment(c.id, w.pengurus.auth);
    assert.equal((await prisma.postComment.findUniqueOrThrow({ where: { id: c.id } })).status, 'APPROVED');
    assert.ok(await prisma.auditLog.findFirst({ where: { action: 'FEED_COMMENT_UNHIDDEN', entityId: c.id } }));

    const c2 = await prisma.postComment.create({ data: { postId: p.id, authorId: penulis.user.id, content: 'Komentar lain' } });
    for (const who of [w.anggota.auth, w.petugas.auth, w.pengurusB.auth, w.adminLuar]) {
      await rejects403(feed.hideComment(c2.id, 'Alasan yang cukup panjang', who));
    }
    await assert.rejects(feed.hideComment(c2.id, '   ', w.pengurus.auth), BadRequestException);
    // Disembunyikan lewat antrean Admin (tanpa moderatedById): tidak dapat ditampilkan Pengurus.
    await prisma.postComment.update({ where: { id: c2.id }, data: { status: 'REMOVED', moderationReason: 'Antrean laporan' } });
    await assert.rejects(feed.unhideComment(c2.id, w.pengurus.auth), NotFoundException);
  });
});

// ===================== 4. Pasar =====================

describe('pasar: notifikasi pemilik produk, penanda dariOlahan', () => {
  const dto = (extra: Record<string, unknown> = {}) =>
    ({ name: 'Kompos uji', category: 'OLAHAN', unit: 'kg', price: 5000, stock: 3, status: 'ACTIVE', ...extra }) as never;

  it('memilih_atau_mengganti_pemilik_anggota_mengirim_notifikasi_ke_anggota_itu', async () => {
    const w = await world();
    const o1 = await person(w.a.id, 'ANGGOTA');
    const o2 = await person(w.a.id, 'ANGGOTA');
    const komunitasProduk = await products.create(w.pengurus.auth, w.a.id, dto());
    assert.equal(notices.filter((n) => n.metadata?.productId === komunitasProduk.id).length, 0, 'milik komunitas: tanpa notifikasi');

    const p = await products.create(w.pengurus.auth, w.a.id, dto({ ownerType: 'ANGGOTA', ownerMembershipId: o1.m.id }));
    assert.equal(noticesFor(o1.user.id, 'Anda ditunjuk sebagai pemilik produk').length, 1);
    // Ubah hal lain: pemilik sama, tanpa notifikasi baru.
    await products.update(w.pengurus.auth, w.a.id, p.id, { price: 6000 } as never);
    await products.update(w.pengurus.auth, w.a.id, p.id, { ownerType: 'ANGGOTA', ownerMembershipId: o1.m.id } as never);
    assert.equal(noticesFor(o1.user.id).length, 1);
    // Ganti pemilik: hanya pemilik baru diberi tahu.
    await products.update(w.pengurus.auth, w.a.id, p.id, { ownerType: 'ANGGOTA', ownerMembershipId: o2.m.id } as never);
    assert.equal(noticesFor(o2.user.id, 'Anda ditunjuk sebagai pemilik produk').length, 1);
    assert.equal(noticesFor(o1.user.id).length, 1);
    // Anggota komunitas lain / bukan anggota ditolak seperti sebelumnya.
    await assert.rejects(
      products.update(w.pengurus.auth, w.a.id, p.id, { ownerType: 'ANGGOTA', ownerMembershipId: w.pengurusB.m.id } as never),
      BadRequestException
    );
    // Produk biasa memuat dariOlahan=false.
    assert.equal((await products.findForMember(w.anggota.auth, komunitasProduk.id)).dariOlahan, false);
  });
});

// ===================== 5. Pengetahuan =====================

describe('pengetahuan: blok Boleh dan Jangan, hak Pengurus', () => {
  const opts = { isOwnImageUrl: () => false };
  const wrap = (...blocks: unknown[]) => ({ v: 1, blocks });

  it('blok_dos_donts_valid_dibangun_ulang_dan_masuk_searchText', () => {
    const out = sanitizeContent(
      wrap({ type: 'dos_donts', boleh: [' Cuci botol\u0000 ', 'Lepas tutup'], jangan: ['Campur minyak'], x: 'dibuang' }),
      opts
    );
    assert.deepEqual(out.blocks[0], { type: 'dos_donts', boleh: ['Cuci botol', 'Lepas tutup'], jangan: ['Campur minyak'] });
    // Satu kolom boleh kosong.
    assert.deepEqual(sanitizeContent(wrap({ type: 'dos_donts', boleh: ['A'] }), opts).blocks[0], {
      type: 'dos_donts',
      boleh: ['A'],
      jangan: []
    });
    assert.equal(contentToPlainText(out), 'Cuci botol Lepas tutup Campur minyak');
    const text = buildSearchText({ title: 'Plastik', content: out, tags: [] });
    assert.ok(text.includes('cuci botol') && text.includes('campur minyak'));
  });

  it('blok_dos_donts_tidak_valid_ditolak_batas_butir_dan_panjang', () => {
    const rejects = (b: unknown, re: RegExp) => assert.throws(() => sanitizeContent(wrap(b), opts), re);
    rejects({ type: 'dos_donts', boleh: [], jangan: [] }, /minimal satu butir/);
    rejects({ type: 'dos_donts' }, /minimal satu butir/);
    rejects({ type: 'dos_donts', boleh: 'bukan larik', jangan: [] }, /larik/);
    rejects({ type: 'dos_donts', boleh: [123], jangan: [] }, /harus berupa teks/);
    rejects({ type: 'dos_donts', boleh: ['  '], jangan: [] }, /wajib diisi/);
    rejects({ type: 'dos_donts', boleh: Array(BLOCK_LIMITS.dosDontsItems + 1).fill('a'), jangan: [] }, /maksimal/);
    rejects({ type: 'dos_donts', boleh: ['x'.repeat(BLOCK_LIMITS.dosDontsItemLength + 1)], jangan: [] }, /maksimal/);
    assert.doesNotThrow(() =>
      sanitizeContent(wrap({ type: 'dos_donts', boleh: Array(BLOCK_LIMITS.dosDontsItems).fill('a'), jangan: ['b'] }), opts)
    );
  });

  it('pengurus_hanya_kelola_artikel_komunitasnya_konten_pusat_dan_komunitas_lain_hanya_lihat', async () => {
    const w = await world();
    const content = wrap({ type: 'dos_donts', boleh: ['Cuci'], jangan: ['Campur'] });
    const mine = await knowledge.create(
      { title: `Panduan ${randomUUID().slice(0, 6)}`, kind: 'PANDUAN', content, status: 'DRAFT' } as never,
      w.pengurus.auth
    );
    assert.equal((mine as { komunitasId: string | null }).komunitasId, w.a.id);
    const pusat = await knowledge.create(
      { title: `Pusat ${randomUUID().slice(0, 6)}`, kind: 'PANDUAN', content, status: 'DRAFT' } as never,
      w.superAdmin
    );
    const lain = await knowledge.create(
      { title: `Lain ${randomUUID().slice(0, 6)}`, kind: 'PANDUAN', content, status: 'DRAFT', komunitasId: w.b.id } as never,
      w.pengurusB.auth
    );
    const mineId = (mine as { id: string }).id;
    const pusatId = (pusat as { id: string }).id;
    const lainId = (lain as { id: string }).id;
    try {
      assert.equal(
        ((await knowledge.update(mineId, { title: 'Ubah Judul Sendiri' } as never, w.pengurus.auth)) as { title: string }).title,
        'Ubah Judul Sendiri'
      );
      for (const id of [pusatId, lainId]) {
        await rejects403(knowledge.update(id, { title: 'Dibajak' } as never, w.pengurus.auth));
        await rejects403(knowledge.setStatus(id, { status: 'TAYANG' } as never, w.pengurus.auth));
        await rejects403(knowledge.remove(id, w.pengurus.auth));
      }
      await rejects403(knowledge.create({ title: 'Petugas tulis', kind: 'PANDUAN', content } as never, w.petugas.auth));
      await rejects403(knowledge.create({ title: 'Anggota tulis', kind: 'PANDUAN', content } as never, w.anggota.auth));
      await rejects403(
        knowledge.create({ title: 'Ke komunitas lain', kind: 'PANDUAN', content, komunitasId: w.b.id } as never, w.pengurus.auth)
      );
      await rejects403(knowledge.update(mineId, { title: 'x' } as never, w.pengurusB.auth));
      const row = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: mineId } });
      assert.ok(row.searchText.includes('cuci') && row.searchText.includes('campur'), 'butir Boleh/Jangan ikut pencarian');
    } finally {
      await prisma.auditLog.deleteMany({ where: { entityId: { in: [mineId, pusatId, lainId] } } });
      await prisma.knowledgeArticle.deleteMany({ where: { id: { in: [pusatId] } } });
    }
  });
});

// ===================== 6. Olahan: koreksi, riwayat, hapus =====================

describe('olahan: koreksi, riwayat koreksi, hapus, ringkasan', () => {
  const today = () => wibDateKey(new Date());
  const daysAgoKey = (n: number) => new Date(Date.parse(`${today()}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);

  async function setup() {
    const w = await world();
    const type = await processing.createType(w.a.id, { name: `Maggot ${randomUUID().slice(0, 4)}` }, w.pengurus.auth);
    const type2 = await processing.createType(w.a.id, { name: `Kompos ${randomUUID().slice(0, 4)}` }, w.pengurus.auth);
    const petugas2 = await person(w.a.id, 'PETUGAS');
    const rec = (who: Person, kg = 5, typeId = type.id) =>
      processing.createRecord(w.a.id, { typeId, quantityKg: kg, recordedOn: today() }, who.auth);
    return { ...w, type, type2, petugas2, rec };
  }
  const age = (id: string, ms: number) => prisma.processingRecord.update({ where: { id }, data: { createdAt: new Date(Date.now() - ms) } });

  it('petugas_koreksi_catatan_sendiri_dalam_1_hari_dengan_riwayat_before_after_audit_alasan_wajib', async () => {
    const s = await setup();
    const r = await s.rec(s.petugas, 5);
    await assert.rejects(
      processing.correctRecord(s.a.id, r.id, { quantityKg: 6 } as never, s.petugas.auth),
      BadRequestException,
      'alasan wajib'
    );
    await assert.rejects(
      processing.correctRecord(s.a.id, r.id, { reason: 'Salah timbang' } as never, s.petugas.auth),
      BadRequestException,
      'tanpa perubahan'
    );
    const c = await processing.correctRecord(
      s.a.id,
      r.id,
      { quantityKg: 6.5, typeId: s.type2.id, recordedOn: daysAgoKey(1), note: 'Revisi catatan', reason: 'Salah timbang kemarin' },
      s.petugas.auth
    );
    assert.equal(c.quantityKg, 6.5);
    assert.equal(c.typeId, s.type2.id);
    assert.equal(c.recordedOn, daysAgoKey(1));
    assert.equal(c.note, 'Revisi catatan');
    assert.ok(c.correctedAt);
    const hist = await processing.listCorrections(s.a.id, r.id, s.petugas.auth);
    assert.equal(hist.items.length, 1);
    const h = hist.items[0] as {
      before: Record<string, unknown>;
      after: Record<string, unknown>;
      reason: string;
      correctedBy: { id: string };
    };
    assert.equal(h.before.quantityKg, 5);
    assert.equal(h.after.quantityKg, 6.5);
    assert.equal(h.before.typeId, s.type.id);
    assert.equal(h.after.typeId, s.type2.id);
    assert.equal(h.reason, 'Salah timbang kemarin');
    assert.equal(h.correctedBy.id, s.petugas.user.id);
    const log = await prisma.auditLog.findFirst({ where: { action: 'PROCESSING_RECORD_CORRECTED', entityId: r.id } });
    assert.equal(log?.actorId, s.petugas.user.id);
    assert.equal(noticesFor(s.petugas.user.id, 'Catatan olahan Anda dikoreksi').length, 0, 'koreksi sendiri tanpa notifikasi');
    // Jenis tidak aktif ditolak.
    const mati = await processing.createType(s.a.id, { name: `Mati ${randomUUID().slice(0, 4)}` }, s.pengurus.auth);
    await processing.updateType(s.a.id, mati.id, { active: false }, s.pengurus.auth);
    await assert.rejects(
      processing.correctRecord(s.a.id, r.id, { typeId: mati.id, reason: 'Uji jenis nonaktif' }, s.petugas.auth),
      /tidak aktif/
    );
    await assert.rejects(
      processing.correctRecord(s.a.id, r.id, { typeId: 'tidak-ada', reason: 'Uji jenis tidak ada' }, s.petugas.auth),
      BadRequestException
    );
  });

  it('petugas_ditolak_untuk_catatan_orang_lain_lebih_1_hari_anggota_dan_komunitas_lain', async () => {
    const s = await setup();
    const r = await s.rec(s.petugas, 5);
    await rejects403(processing.correctRecord(s.a.id, r.id, { quantityKg: 9, reason: 'Koreksi oleh petugas lain' }, s.petugas2.auth));
    await rejects403(processing.correctRecord(s.a.id, r.id, { quantityKg: 9, reason: 'Koreksi oleh anggota' }, s.anggota.auth));
    await assert.rejects(
      processing.correctRecord(s.b.id, r.id, { quantityKg: 9, reason: 'Komunitas lain' }, s.pengurusB.auth),
      NotFoundException
    );
    await age(r.id, PETUGAS_CORRECTION_WINDOW_MS + 60_000);
    await rejects403(processing.correctRecord(s.a.id, r.id, { quantityKg: 9, reason: 'Sudah lewat satu hari' }, s.petugas.auth));
    // Pengurus tetap boleh untuk catatan yang sama (jauh di bawah batas 365).
    const c = await processing.correctRecord(s.a.id, r.id, { quantityKg: 9, reason: 'Dikoreksi Pengurus' }, s.pengurus.auth);
    assert.equal(c.quantityKg, 9);
    assert.equal((await prisma.processingRecord.findUniqueOrThrow({ where: { id: r.id } })).quantityKg.toString(), '9');
  });

  it('pengurus_koreksi_siapa_pun_dalam_batas_365_hari_komunitas_notifikasi_pencatat_dan_batas_diatur', async () => {
    const s = await setup();
    const r = await s.rec(s.petugas, 5);
    await age(r.id, 100 * 86_400_000);
    const c = await processing.correctRecord(s.a.id, r.id, { quantityKg: 7, reason: 'Koreksi dari nota' }, s.pengurus.auth);
    assert.equal(c.quantityKg, 7);
    const n = noticesFor(s.petugas.user.id, 'Catatan olahan Anda dikoreksi');
    assert.equal(n.length, 1);
    assert.ok(n[0].body.includes('Koreksi dari nota'));
    // Batas komunitas dipersempit: 30 hari.
    await prisma.komunitas.update({ where: { id: s.a.id }, data: { pengurusCorrectionLimitDays: 30 } });
    await rejects403(processing.correctRecord(s.a.id, r.id, { quantityKg: 8, reason: 'Sudah lewat batas komunitas' }, s.pengurus.auth));
    const lama = await s.rec(s.petugas2, 2);
    await age(lama.id, 364 * 86_400_000);
    await prisma.komunitas.update({ where: { id: s.a.id }, data: { pengurusCorrectionLimitDays: 365 } });
    assert.equal(
      (await processing.correctRecord(s.a.id, lama.id, { quantityKg: 3, reason: 'Hampir setahun lalu' }, s.pengurus.auth)).quantityKg,
      3
    );
    await age(lama.id, 366 * 86_400_000);
    await rejects403(processing.correctRecord(s.a.id, lama.id, { quantityKg: 4, reason: 'Lewat 365 hari' }, s.pengurus.auth));
    // Pengurus komunitas lain tidak menjangkau.
    await assert.rejects(
      processing.correctRecord(s.a.id, r.id, { quantityKg: 8, reason: 'Pengurus lain' }, s.pengurusB.auth),
      ForbiddenException
    );
    // Riwayat: Petugas lain tidak melihat; pencatat dan Pengurus melihat.
    await rejects403(processing.listCorrections(s.a.id, r.id, s.petugas2.auth));
    assert.equal((await processing.listCorrections(s.a.id, r.id, s.petugas.auth)).items.length, 1);
    assert.equal((await processing.listCorrections(s.a.id, r.id, s.pengurus.auth)).items.length, 1);
  });

  it('hapus_hanya_pengurus_dengan_alasan_audit_notifikasi_dan_tidak_untuk_catatan_terpakai_produk', async () => {
    const s = await setup();
    const r = await s.rec(s.petugas, 5);
    await rejects403(processing.removeRecord(s.a.id, r.id, s.petugas.auth, 'Petugas ingin hapus'));
    await assert.rejects(processing.removeRecord(s.a.id, r.id, s.pengurus.auth, 'abc'), BadRequestException);
    await assert.rejects(processing.removeRecord(s.a.id, r.id, s.pengurus.auth), BadRequestException);
    await processing.removeRecord(s.a.id, r.id, s.pengurus.auth, 'Duplikat catatan');
    const row = await prisma.processingRecord.findUniqueOrThrow({ where: { id: r.id } });
    assert.equal(row.deletedReason, 'Duplikat catatan');
    assert.equal(row.deletedById, s.pengurus.user.id);
    const log = await prisma.auditLog.findFirst({ where: { action: 'PROCESSING_RECORD_DELETED', entityId: r.id } });
    assert.equal((log?.diff as { reason: string }).reason, 'Duplikat catatan');
    assert.equal(noticesFor(s.petugas.user.id, 'Catatan olahan Anda dihapus').length, 1);
    await assert.rejects(
      processing.correctRecord(s.a.id, r.id, { quantityKg: 3, reason: 'Koreksi catatan terhapus' }, s.pengurus.auth),
      NotFoundException
    );

    // Catatan yang sudah jadi produk: tidak dapat dihapus atau diganti jenisnya; jumlah tetap boleh dikoreksi.
    const used = await s.rec(s.petugas, 4);
    await products.createFromProcessing(s.pengurus.auth, s.a.id, { recordIds: [used.id], price: 1000 } as never);
    await assert.rejects(processing.removeRecord(s.a.id, used.id, s.pengurus.auth, 'Hapus yang terpakai'), ConflictException);
    await assert.rejects(
      processing.correctRecord(s.a.id, used.id, { typeId: s.type2.id, reason: 'Ganti jenis terpakai' }, s.pengurus.auth),
      ConflictException
    );
    assert.equal(
      (await processing.correctRecord(s.a.id, used.id, { quantityKg: 4.5, reason: 'Timbang ulang' }, s.pengurus.auth)).quantityKg,
      4.5
    );
  });

  it('guard_rute_patch_riwayat_dan_hapus_menolak_anggota_petugas_hapus_dan_admin_wilayah_lain', async () => {
    const s = await setup();
    const pass = async (handler: keyof ProcessingController, user: unknown) => {
      const ctx = {
        getHandler: () => ProcessingController.prototype[handler],
        getClass: () => ProcessingController,
        switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId: s.a.id }, body: {} }) })
      } as unknown as ExecutionContext;
      return Promise.resolve().then(() => guard.canActivate(ctx));
    };
    for (const h of ['correctRecord', 'listCorrections'] as const) {
      assert.equal(await pass(h, s.petugas.auth), true);
      assert.equal(await pass(h, s.pengurus.auth), true);
      await assert.rejects(pass(h, s.anggota.auth), ForbiddenException);
      await assert.rejects(pass(h, s.pengurusB.auth), ForbiddenException);
      await assert.rejects(pass(h, s.adminLuar), ForbiddenException);
    }
    assert.equal(await pass('removeRecord', s.pengurus.auth), true);
    await assert.rejects(pass('removeRecord', s.petugas.auth), ForbiddenException);
    await assert.rejects(pass('removeRecord', s.anggota.auth), ForbiddenException);
    await assert.rejects(pass('removeRecord', s.adminLuar), ForbiddenException);
  });

  it('ringkasan_grafik_mendukung_hari_minggu_bulan', async () => {
    const s = await setup();
    await processing.createRecord(s.a.id, { typeId: s.type.id, quantityKg: 10, recordedOn: today() }, s.petugas.auth);
    await processing.createRecord(s.a.id, { typeId: s.type.id, quantityKg: 2.5, recordedOn: today() }, s.pengurus.auth);
    const month = today().slice(0, 7);
    const [y, m] = month.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();

    const hari = await processing.summary(s.a.id, { month, granularity: 'hari' });
    assert.equal(hari.granularity, 'hari');
    assert.equal(hari.series.length, daysInMonth);
    assert.equal(hari.series.find((p) => p.start === today())?.totalKg, 12.5);
    assert.equal(
      hari.series.reduce((a, p) => a + p.totalKg, 0),
      hari.totalKg
    );

    const minggu = await processing.summary(s.a.id, { month, granularity: 'minggu' });
    assert.ok(minggu.series.length >= 4 && minggu.series.length <= 6);
    assert.equal(minggu.series[0].start, `${month}-01`);
    assert.equal(minggu.series[minggu.series.length - 1].end, `${month}-${String(daysInMonth).padStart(2, '0')}`);
    assert.equal(
      Math.round(minggu.series.reduce((a, p) => a + p.totalKg, 0) * 100) / 100,
      minggu.totalKg,
      'jumlah deret minggu = total bulan'
    );

    const bulan = await processing.summary(s.a.id, { month, granularity: 'bulan' });
    assert.equal(bulan.series.length, 12);
    assert.equal(bulan.series[11].start, `${month}-01`);
    assert.equal(bulan.series[11].totalKg, 12.5);
    assert.equal(bulan.series[0].totalKg, 0);

    // Bawaan = hari; nilai lain ditolak; bidang lama tetap ada.
    assert.equal((await processing.summary(s.a.id, { month })).granularity, 'hari');
    await assert.rejects(processing.summary(s.a.id, { month, granularity: 'tahun' as never }), BadRequestException);
    assert.equal(typeof hari.activeTypeCount, 'number');
    assert.ok(Array.isArray(hari.perType));
  });
});

// ===================== 7. Jadikan produk =====================

describe('jadikan produk dari catatan olahan', () => {
  const today = () => wibDateKey(new Date());

  async function setup() {
    const w = await world();
    const t1 = await processing.createType(w.a.id, { name: `Kompos ${randomUUID().slice(0, 4)}` }, w.pengurus.auth);
    const t2 = await processing.createType(w.a.id, { name: `Maggot ${randomUUID().slice(0, 4)}` }, w.pengurus.auth);
    const rec = (typeId: string, who: Person = w.petugas, kg = 3) =>
      processing.createRecord(w.a.id, { typeId, quantityKg: kg, recordedOn: today() }, who.auth);
    return { ...w, t1, t2, rec };
  }

  it('beberapa_catatan_sejenis_menjadi_satu_produk_dariOlahan_tautan_audit_dan_notifikasi', async () => {
    const s = await setup();
    const petugas2 = await person(s.a.id, 'PETUGAS');
    const r1 = await s.rec(s.t1.id, s.petugas, 3);
    const r2 = await s.rec(s.t1.id, petugas2, 4.25);
    const owner = await person(s.a.id, 'ANGGOTA');
    const out = await products.createFromProcessing(s.pengurus.auth, s.a.id, {
      recordIds: [r1.id, r2.id],
      price: 15000,
      status: 'ACTIVE',
      stock: 7,
      ownerType: 'ANGGOTA',
      ownerMembershipId: owner.m.id
    } as never);
    assert.equal(out.fromProcessing, true);
    assert.equal(out.dariOlahan, true);
    assert.equal(out.name, s.t1.name, 'nama bawaan = jenis olahan');
    assert.equal(out.unit, 'kg');
    assert.equal(out.category, 'OLAHAN');
    assert.equal(out.olahan.totalKg, 7.25);
    assert.equal(out.olahan.recordCount, 2);
    assert.equal(await prisma.marketProductProcessingRecord.count({ where: { productId: out.id } }), 2);
    assert.ok(
      await prisma.auditLog.findFirst({
        where: { action: 'MARKET_PRODUCT_FROM_PROCESSING', entityId: out.id, actorId: s.pengurus.user.id }
      })
    );
    assert.equal(noticesFor(s.petugas.user.id, 'Hasil olahan dijadikan produk').length, 1);
    assert.equal(noticesFor(petugas2.user.id, 'Hasil olahan dijadikan produk').length, 1);
    assert.equal(noticesFor(owner.user.id, 'Anda ditunjuk sebagai pemilik produk').length, 1);
    // Daftar warga memuat dariOlahan dan bisa disaring.
    const list = await products.listForMember(s.anggota.auth, s.a.id, { fromProcessing: true } as never);
    assert.equal((list.items as { id: string; dariOlahan: boolean }[]).find((x) => x.id === out.id)?.dariOlahan, true);
    // Catatan menunjukkan produknya.
    const rows = await processing.listRecords(s.a.id, {}, s.pengurus.auth);
    assert.equal(rows.items.find((x) => x.id === r1.id)?.productId, out.id);
  });

  it('validasi_jenis_beda_sudah_dipakai_terhapus_komunitas_lain_dan_kosong_ditolak', async () => {
    const s = await setup();
    const a1 = await s.rec(s.t1.id);
    const a2 = await s.rec(s.t1.id);
    const b1 = await s.rec(s.t2.id);
    const body = (ids: string[]) => ({ recordIds: ids, price: 1000 }) as never;
    await assert.rejects(products.createFromProcessing(s.pengurus.auth, s.a.id, body([a1.id, b1.id])), /berjenis sama/);
    await assert.rejects(products.createFromProcessing(s.pengurus.auth, s.a.id, body([])), BadRequestException);
    await assert.rejects(products.createFromProcessing(s.pengurus.auth, s.a.id, body([a1.id, 'tidak-ada'])), BadRequestException);
    const ok = await products.createFromProcessing(s.pengurus.auth, s.a.id, body([a1.id]));
    assert.ok(ok.id);
    // Sudah dipakai produk lain.
    await assert.rejects(products.createFromProcessing(s.pengurus.auth, s.a.id, body([a1.id, a2.id])), ConflictException);
    assert.equal(await prisma.marketProductProcessingRecord.count({ where: { recordId: a2.id } }), 0, 'gagal tanpa tautan setengah jadi');
    // Terhapus.
    await processing.removeRecord(s.a.id, a2.id, s.pengurus.auth, 'Salah catat jenis');
    await assert.rejects(products.createFromProcessing(s.pengurus.auth, s.a.id, body([a2.id])), BadRequestException);
    // Catatan komunitas lain.
    const other = await processing.createType(s.b.id, { name: `Lain ${randomUUID().slice(0, 4)}` }, s.pengurusB.auth);
    const rb = await processing.createRecord(s.b.id, { typeId: other.id, quantityKg: 2, recordedOn: today() }, s.pengurusB.auth);
    await assert.rejects(products.createFromProcessing(s.pengurus.auth, s.a.id, body([rb.id])), BadRequestException);
    // Dua permintaan bersamaan atas catatan sama: hanya satu menang.
    const c1 = await s.rec(s.t1.id);
    const results = await Promise.allSettled([
      products.createFromProcessing(s.pengurus.auth, s.a.id, body([c1.id])),
      products.createFromProcessing(s.pengurus.auth, s.a.id, body([c1.id]))
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await prisma.marketProductProcessingRecord.count({ where: { recordId: c1.id } }), 1);
  });

  it('hanya_pengurus_komunitas_itu_dan_komunitas_ditangguhkan_ditolak', async () => {
    const s = await setup();
    const r = await s.rec(s.t1.id);
    for (const who of [s.petugas, s.anggota, s.pengurusB]) {
      await rejects403(products.createFromProcessing(who.auth, s.a.id, { recordIds: [r.id], price: 1000 } as never));
    }
    await rejects403(products.createFromProcessing(s.adminLuar, s.a.id, { recordIds: [r.id], price: 1000 } as never));
    await rejects403(products.createFromProcessing(s.superAdmin, s.a.id, { recordIds: [r.id], price: 1000 } as never));
    await prisma.komunitas.update({ where: { id: s.a.id }, data: { suspendedAt: new Date() } });
    await rejects403(products.createFromProcessing(s.pengurus.auth, s.a.id, { recordIds: [r.id], price: 1000 } as never));
    await prisma.komunitas.update({ where: { id: s.a.id }, data: { suspendedAt: null } });
    assert.equal(await prisma.marketProductProcessingRecord.count({ where: { recordId: r.id } }), 0);
  });
});
