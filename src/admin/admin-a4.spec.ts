/**
 * Admin A4 (13 Des 2026): Hadiah (alasan Admin, redemptionCount, nama pemroses, massal, ekspor, hadiah global Admin Wilayah baca saja),
 * Event (alasan Admin, ekspor peserta, bagikan poin global Super Admin saja, pratinjau poin), Moderasi (respons antrean, filter
 * komunitasId/search, massal beralasan baku, audit+notifikasi komentar, pulihkan komentar, pagar wilayah), lapor komentar, dan
 * Pengetahuan (owner/komunitasId, pagar wilayah, urutan FAQ, ringkasan, massal konten pusat, arsip konten komunitas beralasan).
 * Berjalan di rumahpilah_test: pnpm test:admin-a4 (lewat pembungkus).
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { AuthUser } from '@green-community/types';
import { CommunityFeedService } from '../community-feed/community-feed.service';
import { EXPORT_FORMATS } from '../common/export-file';
import { EventsService } from '../events/events.service';
import { MediaService } from '../media/media.service';
import { KnowledgeHubService } from '../knowledge-hub/knowledge-hub.service';
import { ModerationService } from '../moderation/moderation.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { RewardsService } from '../rewards/rewards.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { authUser, cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';

let prisma: PrismaService;
const sfx = randomUUID().slice(0, 8);
const KEC = `A4-${sfx}`;
const KEC_OTHER = `A4x-${sfx}`;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REASON = 'Melanggar aturan komunitas';

const track = {
  users: [] as string[],
  komunitas: [] as string[],
  rewards: [] as string[],
  events: [] as string[],
  posts: [] as string[],
  queue: [] as string[],
  articles: [] as string[]
};
type Auth = AuthUser;
let superAdmin: Auth;
let adminA: Auth; // Admin Wilayah KEC
let adminOther: Auth; // Admin Wilayah KEC_OTHER
let kA: { id: string; name: string };
let kC: { id: string; name: string }; // KEC_OTHER
let pengurusA: { user: string; auth: Auth; membershipId: string };
let pengurusC: { user: string; auth: Auth; membershipId: string };
let anggotaA: { user: string; auth: Auth; membershipId: string };
let outsider: { user: string; auth: Auth; membershipId: string }; // anggota komunitas C
let rewards: RewardsService;
let events: EventsService;
let moderation: ModerationService;
let feed: CommunityFeedService;
let knowledge: KnowledgeHubService;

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
const adminChangeNotifs = async (userId: string) =>
  (await notifFor(userId)).filter((n) => (n.metadata as { kind?: string } | null)?.kind === 'ADMIN_CHANGE');
const auditOf = (entityId: string, action: string) =>
  prisma.auditLog.findMany({ where: { entityId, action }, orderBy: { createdAt: 'desc' } });
const rejectsWith = async (p: Promise<unknown>, cls: new (...a: never[]) => HttpException) => assert.rejects(p, cls);

async function newReward(creator: Auth, komunitasId: string | null, name = `Hadiah ${randomUUID().slice(0, 6)}`) {
  const r = await rewards.create(
    { name, category: 'LAINNYA', costPoints: 10, stock: 5, komunitasId: komunitasId ?? undefined } as never,
    creator.id,
    creator
  );
  track.rewards.push(r.id);
  return r;
}
async function newEvent(creator: Auth, komunitasId: string | null, extra: Record<string, unknown> = {}) {
  const e = await events.create(
    {
      title: `Event ${randomUUID().slice(0, 6)}`,
      description: 'Uji',
      startsAt: new Date(Date.now() + 3 * DAY).toISOString(),
      pointsReward: 10,
      komunitasId: komunitasId ?? undefined,
      ...extra
    } as never,
    creator.id,
    creator
  );
  track.events.push(e.id);
  return e;
}
async function postWithComment(komunitasId: string, author: { user: string }, comment = `komentar ${randomUUID().slice(0, 6)}`) {
  const post = await prisma.communityPost.create({ data: { komunitasId, authorId: author.user, content: `isi post induk ${comment}` } });
  track.posts.push(post.id);
  const c = await prisma.postComment.create({ data: { postId: post.id, authorId: author.user, content: comment } });
  return { post, comment: c };
}
async function report(targetType: 'POST' | 'COMMENT', targetId: string, reportedBy: string, reason = 'spam') {
  const q = await prisma.moderationQueueItem.create({ data: { targetType, targetId, reportReason: reason, reportedById: reportedBy } });
  track.queue.push(q.id);
  return q;
}
const textContent = (t = 'Isi uji pengetahuan') => ({ v: 1, blocks: [{ type: 'paragraph', text: t }] });
async function newArticle(actor: Auth, extra: Record<string, unknown> = {}) {
  const a = await knowledge.create(
    { title: `Konten ${randomUUID().slice(0, 6)}`, kind: 'ARTIKEL', status: 'TAYANG', content: textContent(), ...extra } as never,
    actor
  );
  track.articles.push(a.id);
  return a;
}

before(async () => {
  prisma = await createTestPrisma();
  const notif = { notify: async () => undefined } as never;
  rewards = new RewardsService(prisma, new PointsWalletService(prisma), notif);
  events = new EventsService(prisma, new EventEmitter2(), new PointRulesService(prisma));
  feed = new CommunityFeedService(prisma);
  moderation = new ModerationService(prisma, undefined, feed);
  const media = new MediaService({ save: async () => ({ url: '', key: '' }) }, fakeConfig({ APP_PUBLIC_URL: 'http://localhost:3333' }));
  knowledge = new KnowledgeHubService(prisma, media, new WasteCatalogService(prisma));
  kA = await approved(KEC);
  kC = await approved(KEC_OTHER);
  pengurusA = await member(kA.id, 'PENGURUS');
  pengurusC = await member(kC.id, 'PENGURUS');
  anggotaA = await member(kA.id, 'ANGGOTA');
  outsider = await member(kC.id, 'ANGGOTA');
  superAdmin = await admin('SUPER_ADMIN');
  adminA = await admin('REGIONAL_ADMIN', KEC);
  adminOther = await admin('REGIONAL_ADMIN', KEC_OTHER);
});

after(async () => {
  if (!prisma) return;
  const uids = track.users;
  await prisma.notification.deleteMany({ where: { userId: { in: uids } } });
  await prisma.rewardRedemption.deleteMany({ where: { rewardId: { in: track.rewards } } });
  await prisma.rewardCatalogItem.deleteMany({ where: { id: { in: track.rewards } } });
  await prisma.event.deleteMany({ where: { id: { in: track.events } } });
  await prisma.moderationQueueItem.deleteMany({ where: { id: { in: track.queue } } });
  await prisma.postComment.deleteMany({ where: { postId: { in: track.posts } } });
  await prisma.communityPost.deleteMany({ where: { id: { in: track.posts } } });
  await prisma.knowledgeArticle.deleteMany({ where: { id: { in: track.articles } } });
  await prisma.wasteCatalogItem.deleteMany({ where: { komunitasId: { in: track.komunitas } } });
  await prisma.pointsLedgerEntry.deleteMany({ where: { membership: { komunitasId: { in: track.komunitas } } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ komunitasId: { in: track.komunitas } }, { actorId: { in: uids } }] } });
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: uids } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('A4 Hadiah', () => {
  it('Admin ubah/nonaktifkan/hapus hadiah komunitas buatan Pengurus: alasan wajib, audit byAdmin, notifikasi Pengurus', async () => {
    const r = await newReward(pengurusA.auth, kA.id);
    await rejectsWith(rewards.update(r.id, { costPoints: 20 }, adminA.id, adminA), BadRequestException);
    await rejectsWith(rewards.update(r.id, { costPoints: 20, reason: 'abc' }, adminA.id, adminA), BadRequestException);
    const before = (await adminChangeNotifs(pengurusA.user)).length;
    const upd = await rewards.update(r.id, { costPoints: 20, reason: REASON }, adminA.id, adminA);
    assert.equal(upd.costPoints, 20);
    const a1 = (await auditOf(r.id, 'REWARD_UPDATED'))[0];
    const d1 = a1.diff as { byAdmin?: boolean; reason?: string };
    assert.equal(d1.byAdmin, true);
    assert.equal(d1.reason, REASON);
    assert.equal((await adminChangeNotifs(pengurusA.user)).length, before + 1);

    await rewards.update(r.id, { isActive: false, reason: REASON }, adminA.id, adminA);
    assert.equal((await auditOf(r.id, 'REWARD_DEACTIVATED')).length, 1);
    assert.equal(((await auditOf(r.id, 'REWARD_DEACTIVATED'))[0].diff as { byAdmin?: boolean }).byAdmin, true);

    await rejectsWith(rewards.remove(r.id, adminA.id, adminA), BadRequestException);
    assert.deepEqual(await rewards.remove(r.id, adminA.id, adminA, REASON), { removed: true });
    const del = (await auditOf(r.id, 'REWARD_DELETED'))[0].diff as { byAdmin?: boolean; reason?: string };
    assert.equal(del.byAdmin, true);
    assert.equal(del.reason, REASON);
  });

  it('Pengurus mengubah hadiahnya sendiri tetap tanpa alasan (perilaku lama); Admin Wilayah lain 403', async () => {
    const r = await newReward(pengurusA.auth, kA.id);
    await rewards.update(r.id, { costPoints: 11 }, pengurusA.user, pengurusA.auth);
    assert.equal(((await auditOf(r.id, 'REWARD_UPDATED'))[0].diff as { byAdmin?: boolean }).byAdmin, undefined);
    await rejectsWith(rewards.update(r.id, { costPoints: 12, reason: REASON }, adminOther.id, adminOther), ForbiddenException);
  });

  it('hadiah buatan Admin: alasan opsional, tanpa notifikasi Pengurus', async () => {
    const r = await newReward(adminA, kA.id);
    const before = (await adminChangeNotifs(pengurusA.user)).length;
    await rewards.update(r.id, { costPoints: 15 }, adminA.id, adminA);
    assert.equal((await adminChangeNotifs(pengurusA.user)).length, before);
  });

  it('A4-D2: hadiah Global baca saja untuk Admin Wilayah (403), Super Admin boleh', async () => {
    const g = await newReward(superAdmin, null);
    await rejectsWith(rewards.update(g.id, { costPoints: 12, reason: REASON }, adminA.id, adminA), ForbiddenException);
    await rejectsWith(rewards.remove(g.id, adminA.id, adminA, REASON), ForbiddenException);
    await rejectsWith(rewards.create({ name: 'X', category: 'LAINNYA', costPoints: 5 } as never, adminA.id, adminA), ForbiddenException);
    const ok = await rewards.update(g.id, { costPoints: 12 }, superAdmin.id, superAdmin);
    assert.equal(ok.costPoints, 12);
    // tetap terlihat (baca)
    assert.ok((await rewards.findMany(undefined, true, adminA)).some((x) => x.id === g.id));
  });

  it('GET /rewards mengirim redemptionCount; riwayat penukaran mengirim nama pemroses', async () => {
    const r = await newReward(pengurusA.auth, kA.id);
    const red1 = await prisma.rewardRedemption.create({
      data: {
        membershipId: anggotaA.membershipId,
        rewardId: r.id,
        pointsSpent: 10,
        status: 'FULFILLED',
        fulfilledAt: new Date(),
        fulfilledById: pengurusA.user,
        code: `TKR-${sfx}1`
      }
    });
    const red2 = await prisma.rewardRedemption.create({
      data: {
        membershipId: anggotaA.membershipId,
        rewardId: r.id,
        pointsSpent: 10,
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledById: adminA.id,
        cancelReason: 'x',
        code: `TKR-${sfx}2`
      }
    });
    const list = await rewards.findMany(undefined, true, adminA);
    assert.equal(list.find((x) => x.id === r.id)?.redemptionCount, 2);
    assert.equal((await rewards.findVisible(r.id, adminA)).redemptionCount, 2);
    const managed = await rewards.findManagedRedemptions({ komunitasId: kA.id, pageSize: 50 } as never, adminA);
    const m1 = managed.items.find((i) => i.id === red1.id);
    const m2 = managed.items.find((i) => i.id === red2.id);
    assert.ok(m1 && m2);
    assert.equal(m1.fulfilledByName, (await prisma.user.findUniqueOrThrow({ where: { id: pengurusA.user } })).name);
    assert.equal(m1.cancelledByName, null);
    assert.equal(m2.cancelledByName, (await prisma.user.findUniqueOrThrow({ where: { id: adminA.id } })).name);
  });

  it('PATCH bulk-active: {total,berhasil,dilewati,hasil[]}, alasan wajib, global & luar wilayah dilewati', async () => {
    const rA = await newReward(pengurusA.auth, kA.id);
    const rG = await newReward(superAdmin, null);
    const rC = await newReward(pengurusC.auth, kC.id);
    await rejectsWith(rewards.bulkActive({ ids: [rA.id], isActive: false } as never, adminA), BadRequestException);
    await rejectsWith(rewards.bulkActive({ ids: [rA.id], isActive: false, reason: REASON } as never, pengurusA.auth), ForbiddenException);
    const res = await rewards.bulkActive({ ids: [rA.id, rG.id, rC.id, 'tidak-ada'], isActive: false, reason: REASON }, adminA);
    assert.equal(res.total, 4);
    assert.equal(res.berhasil, 1);
    assert.equal(res.dilewati, 3);
    assert.equal(res.hasil.find((h) => h.id === rA.id)?.status, 'BERHASIL');
    assert.equal(res.hasil.find((h) => h.id === rG.id)?.status, 'DILEWATI');
    assert.equal(res.hasil.find((h) => h.id === rC.id)?.status, 'DILEWATI');
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: rA.id } })).isActive, false);
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: rG.id } })).isActive, true);
    // diaktifkan lagi
    const again = await rewards.bulkActive({ ids: [rA.id], isActive: true, reason: REASON }, adminA);
    assert.equal(again.berhasil, 1);
  });

  it('ekspor riwayat penukaran csv/xlsx/pdf, tercatat di audit; luar wilayah 403', async () => {
    const r = await newReward(pengurusA.auth, kA.id);
    await prisma.rewardRedemption.create({
      data: { membershipId: anggotaA.membershipId, rewardId: r.id, pointsSpent: 10, code: `TKR-${sfx}3` }
    });
    for (const format of EXPORT_FORMATS) {
      const f = await rewards.exportRedemptions({ komunitasId: kA.id } as never, adminA, format);
      assert.ok(f.count >= 1);
      assert.equal(f.truncated, false);
      assert.ok(f.filename.endsWith(`.${format}`));
      if (format === 'pdf') assert.equal(f.buffer.subarray(0, 5).toString(), '%PDF-');
      if (format === 'xlsx') assert.equal(f.buffer.subarray(0, 2).toString(), 'PK');
      if (format === 'csv') assert.match(f.buffer.toString('utf8'), /Tanggal tukar,Kode,Anggota,Komunitas,Hadiah/);
    }
    assert.ok((await prisma.auditLog.count({ where: { actorId: adminA.id, action: 'REWARD_REDEMPTIONS_EXPORTED' } })) >= 3);
    await rejectsWith(rewards.exportRedemptions({ komunitasId: kA.id } as never, adminOther, 'csv'), ForbiddenException);
    await rejectsWith(rewards.exportRedemptions({} as never, anggotaA.auth, 'csv'), ForbiddenException);
  });
});

describe('A4 Event', () => {
  it('Admin ubah/hapus/batal event komunitas buatan Pengurus: alasan wajib, audit byAdmin, notifikasi Pengurus', async () => {
    const e = await newEvent(pengurusA.auth, kA.id);
    await rejectsWith(events.update(e.id, { title: 'Baru' }, adminA.id, adminA), BadRequestException);
    const before = (await adminChangeNotifs(pengurusA.user)).length;
    await events.update(e.id, { title: 'Judul baru', reason: REASON }, adminA.id, adminA);
    const d = (await auditOf(e.id, 'EVENT_UPDATED'))[0].diff as { byAdmin?: boolean; reason?: string; title?: unknown };
    assert.equal(d.byAdmin, true);
    assert.equal(d.reason, REASON);
    assert.ok(d.title);
    assert.equal((await adminChangeNotifs(pengurusA.user)).length, before + 1);
    await rejectsWith(events.update(e.id, { title: 'X', reason: REASON }, adminOther.id, adminOther), ForbiddenException);

    await rejectsWith(events.cancel(e.id, 'x', adminA), BadRequestException);
    await events.cancel(e.id, REASON, adminA);
    assert.equal(((await auditOf(e.id, 'EVENT_CANCELLED'))[0].diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((await adminChangeNotifs(pengurusA.user)).length, before + 2);

    const e2 = await newEvent(pengurusA.auth, kA.id);
    await rejectsWith(events.remove(e2.id, adminA.id, adminA), BadRequestException);
    await events.remove(e2.id, adminA.id, adminA, REASON);
    const del = (await auditOf(e2.id, 'EVENT_DELETED'))[0].diff as { byAdmin?: boolean; reason?: string };
    assert.equal(del.byAdmin, true);
    assert.equal(del.reason, REASON);
  });

  it('bagikan poin: event komunitas buatan Pengurus oleh Admin beralasan + notifikasi; event Global hanya Super Admin (A4-D2)', async () => {
    const e = await newEvent(pengurusA.auth, kA.id);
    await prisma.event.update({ where: { id: e.id }, data: { startsAt: new Date(Date.now() - 60_000) } }); // L7: kehadiran/poin hanya setelah event mulai
    await prisma.eventParticipant.create({ data: { eventId: e.id, membershipId: anggotaA.membershipId, qualifiedAt: new Date() } });
    const pv = await events.awardPreview(e.id, adminA);
    assert.equal(pv.penerima, 1);
    assert.equal(pv.totalPoin, 10);
    assert.equal(pv.sudahDibagikan, false);
    await rejectsWith(events.awardPreview(e.id, adminOther), ForbiddenException);
    assert.equal((await events.awardPreview(e.id, pengurusA.auth)).penerima, 1);
    await rejectsWith(events.awardPreview(e.id, anggotaA.auth), ForbiddenException);

    await rejectsWith(events.awardPoints(e.id, adminA.id, adminA), BadRequestException);
    const before = (await adminChangeNotifs(pengurusA.user)).length;
    const res = await events.awardPoints(e.id, adminA.id, adminA, REASON);
    assert.equal(res.awardedCount, 1);
    const d = (await auditOf(e.id, 'EVENT_POINTS_AWARDED'))[0].diff as { byAdmin?: boolean; reason?: string };
    assert.equal(d.byAdmin, true);
    assert.equal(d.reason, REASON);
    assert.equal((await adminChangeNotifs(pengurusA.user)).length, before + 1);
    assert.equal((await events.awardPreview(e.id, adminA)).sudahDibagikan, true);

    const g = await newEvent(superAdmin, null);
    await prisma.event.update({ where: { id: g.id }, data: { startsAt: new Date(Date.now() - 60_000) } }); // L7: kehadiran/poin hanya setelah event mulai
    await prisma.eventParticipant.create({ data: { eventId: g.id, membershipId: anggotaA.membershipId, qualifiedAt: new Date() } });
    await rejectsWith(events.awardPreview(g.id, adminA), ForbiddenException);
    await rejectsWith(events.awardPoints(g.id, adminA.id, adminA, REASON), ForbiddenException);
    await rejectsWith(events.update(g.id, { title: 'x', reason: REASON }, adminA.id, adminA), ForbiddenException);
    assert.equal((await events.awardPoints(g.id, superAdmin.id, superAdmin)).awardedCount, 1);
  });

  it('peserta event Global disaring ke komunitas sewilayah untuk Admin Wilayah (detail, daftar peserta, ekspor, hitungan); Super Admin melihat semua', async () => {
    const g = await newEvent(superAdmin, null);
    await prisma.eventParticipant.create({ data: { eventId: g.id, membershipId: anggotaA.membershipId, qualifiedAt: new Date() } });
    await prisma.eventParticipant.create({ data: { eventId: g.id, membershipId: outsider.membershipId, qualifiedAt: new Date() } });

    const all = await events.findOne(g.id, superAdmin);
    assert.equal(all.participants.length, 2);
    const scoped = await events.findOne(g.id, adminA);
    assert.equal(scoped.participants.length, 1);
    assert.equal(scoped.participants[0].membershipId, anggotaA.membershipId);

    assert.equal((await events.detail(g.id, superAdmin)).participantCount, 2);
    const det = await events.detail(g.id, adminA);
    assert.equal(det.participantCount, 1);
    assert.equal(det.participantPreview.length, 1);
    assert.equal((await events.detail(g.id, adminOther)).participantCount, 1);

    const lst = await events.list({ pageSize: 100 } as never, adminA);
    const row = lst.items.find((i) => i.id === g.id);
    assert.equal(row?.participantCount, 1);
    assert.equal(row?.komunitasCount, 1);

    assert.equal((await events.exportParticipants(g.id, adminA, 'csv')).count, 1);
    assert.equal((await events.exportParticipants(g.id, adminOther, 'csv')).count, 1);
    assert.equal((await events.exportParticipants(g.id, superAdmin, 'csv')).count, 2);
    const csv = (await events.exportParticipants(g.id, adminA, 'csv')).buffer.toString('utf8');
    assert.ok(!csv.includes(kC.name));

    // negatif: Admin Wilayah tanpa wilayah 403 di semua jalur
    const noScope = await admin('REGIONAL_ADMIN');
    await rejectsWith(events.findOne(g.id, noScope), ForbiddenException);
    await rejectsWith(events.detail(g.id, noScope), ForbiddenException);
    await rejectsWith(events.exportParticipants(g.id, noScope, 'csv'), ForbiddenException);
  });

  it('ekspor peserta csv/xlsx/pdf; hanya yang berhak melihat daftar peserta', async () => {
    const e = await newEvent(pengurusA.auth, kA.id);
    await prisma.eventParticipant.create({ data: { eventId: e.id, membershipId: anggotaA.membershipId, qualifiedAt: new Date() } });
    for (const format of EXPORT_FORMATS) {
      const f = await events.exportParticipants(e.id, adminA, format);
      assert.equal(f.count, 1);
      assert.ok(f.filename.endsWith(`.${format}`));
      if (format === 'pdf') assert.equal(f.buffer.subarray(0, 5).toString(), '%PDF-');
      if (format === 'xlsx') assert.equal(f.buffer.subarray(0, 2).toString(), 'PK');
      if (format === 'csv') assert.match(f.buffer.toString('utf8'), /Nama,Kode anggota,Komunitas,Tanggal daftar,Hadir/);
    }
    assert.equal((await events.exportParticipants(e.id, pengurusA.auth, 'csv')).count, 1);
    await rejectsWith(events.exportParticipants(e.id, adminOther, 'csv'), ForbiddenException);
    await rejectsWith(events.exportParticipants(e.id, anggotaA.auth, 'csv'), ForbiddenException);
    await rejectsWith(events.exportParticipants(e.id, pengurusC.auth, 'csv'), ForbiddenException);
  });
});

describe('A4 Moderasi dan Feed', () => {
  it('respons antrean: komunitasName, parentPostSnippet, reviewedByName/Role; filter komunitasId dan search; pagar wilayah', async () => {
    const tag = `kata-${randomUUID().slice(0, 6)}`;
    const a = await postWithComment(kA.id, anggotaA, `komentar ${tag}`);
    const c = await postWithComment(kC.id, outsider, `komentar lain ${tag}`);
    const qa = await report('COMMENT', a.comment.id, anggotaA.user, 'kasar');
    const qc = await report('COMMENT', c.comment.id, outsider.user, 'kasar');
    const qpost = await report('POST', a.post.id, anggotaA.user, 'iklan');

    const all = await moderation.listQueue('PENDING', undefined, 1, 100, superAdmin.id, { search: tag });
    const ia = all.items.find((i) => i.id === qa.id);
    assert.ok(ia && all.items.some((i) => i.id === qc.id));
    assert.equal(ia.komunitasName, kA.name);
    assert.equal(ia.komunitasId, kA.id);
    assert.match(ia.parentPostSnippet ?? '', /isi post induk/);
    assert.equal(ia.reviewedByName, null);
    assert.equal(all.items.find((i) => i.id === qpost.id)?.parentPostSnippet ?? null, null);

    const byK = await moderation.listQueue('PENDING', undefined, 1, 100, superAdmin.id, { komunitasId: kA.id, search: tag });
    assert.ok(byK.items.some((i) => i.id === qa.id) && byK.items.some((i) => i.id === qpost.id));
    assert.ok(byK.items.every((i) => i.komunitasId === kA.id));
    assert.ok(!byK.items.some((i) => i.id === qc.id));

    // Admin Wilayah: hanya wilayahnya; komunitasId luar wilayah 403
    const scoped = await moderation.listQueue('PENDING', undefined, 1, 100, adminA.id, { search: tag });
    assert.ok(scoped.items.some((i) => i.id === qa.id));
    assert.ok(!scoped.items.some((i) => i.id === qc.id));
    await rejectsWith(moderation.listQueue('PENDING', undefined, 1, 100, adminA.id, { komunitasId: kC.id }), ForbiddenException);

    // cari lewat alasan laporan
    const byReason = await moderation.listQueue('PENDING', undefined, 1, 100, superAdmin.id, { search: 'kasar', komunitasId: kA.id });
    assert.ok(byReason.items.some((i) => i.id === qa.id));

    // setelah diputus: reviewedByName + role
    await moderation.review(qa.id, adminA.id, 'APPROVE');
    const done = await moderation.listQueue('APPROVED', undefined, 1, 100, adminA.id, { search: tag });
    const di = done.items.find((i) => i.id === qa.id);
    assert.equal(di?.reviewedByName, (await prisma.user.findUniqueOrThrow({ where: { id: adminA.id } })).name);
    assert.equal(di?.reviewedByRole, 'REGIONAL_ADMIN');
  });

  it('REMOVE komentar lewat antrean: alasan baku wajib (controller), AuditLog byAdmin di komunitas, notifikasi Pengurus; pulihkan komentar', async () => {
    const a = await postWithComment(kA.id, anggotaA);
    const q = await report('COMMENT', a.comment.id, anggotaA.user);
    await rejectsWith(moderation.review(q.id, adminA.id, 'REMOVE', undefined, true), BadRequestException);
    await rejectsWith(moderation.review(q.id, adminA.id, 'REMOVE', 'alasan bebas', true), BadRequestException);
    await rejectsWith(moderation.review(q.id, adminOther.id, 'REMOVE', 'Spam atau promosi', true), ForbiddenException);
    const before = (await adminChangeNotifs(pengurusA.user)).length;
    await moderation.review(q.id, adminA.id, 'REMOVE', 'Spam atau promosi', true);
    const c = await prisma.postComment.findUniqueOrThrow({ where: { id: a.comment.id } });
    assert.equal(c.status, 'REMOVED');
    assert.equal(c.moderatedById, adminA.id);
    const audit = (await auditOf(a.comment.id, 'MODERATION_QUEUE_REMOVE'))[0];
    assert.equal(audit.komunitasId, kA.id);
    assert.equal((audit.diff as { byAdmin?: boolean }).byAdmin, true);
    assert.equal((await adminChangeNotifs(pengurusA.user)).length, before + 1);

    // Pulihkan: Admin sewilayah boleh; wilayah lain 403; Pengurus tidak lewat jalur ini
    await rejectsWith(moderation.restoreComment(a.comment.id, adminOther), ForbiddenException);
    const res = await moderation.restoreComment(a.comment.id, adminA);
    assert.equal(res.status, 'APPROVED');
    assert.equal((await prisma.postComment.findUniqueOrThrow({ where: { id: a.comment.id } })).status, 'APPROVED');
    assert.equal(((await auditOf(a.comment.id, 'FEED_COMMENT_UNHIDDEN'))[0].diff as { byAdmin?: boolean }).byAdmin, true);
    await rejectsWith(moderation.restoreComment(a.comment.id, adminA), NotFoundException);
    // Logika Pengurus lama tetap: komentar yang disembunyikan Admin tidak dapat dipulihkan Pengurus
    const b = await postWithComment(kA.id, anggotaA);
    const qb = await report('COMMENT', b.comment.id, anggotaA.user);
    await moderation.review(qb.id, adminA.id, 'REMOVE', 'Spam atau promosi', true);
    await rejectsWith(feed.unhideComment(b.comment.id, pengurusA.auth), ForbiddenException);
  });

  it('PATCH queue/bulk: alasan baku wajib untuk Sembunyikan, di luar wilayah/sudah diputus dilewati, Biarkan tanpa alasan', async () => {
    const x = await postWithComment(kA.id, anggotaA);
    const y = await postWithComment(kA.id, anggotaA);
    const z = await postWithComment(kC.id, outsider);
    const qx = await report('COMMENT', x.comment.id, anggotaA.user);
    const qy = await report('COMMENT', y.comment.id, anggotaA.user);
    const qz = await report('COMMENT', z.comment.id, outsider.user);
    await rejectsWith(moderation.bulkReview([qx.id], 'REMOVE', undefined, adminA.id), BadRequestException);
    await rejectsWith(moderation.bulkReview([qx.id], 'REMOVE', 'terserah', adminA.id), BadRequestException);
    const res = await moderation.bulkReview([qx.id, qz.id, 'tidak-ada'], 'REMOVE', 'Informasi menyesatkan', adminA.id);
    assert.equal(res.total, 3);
    assert.equal(res.berhasil, 1);
    assert.equal(res.dilewati, 2);
    assert.equal(res.hasil.find((h) => h.id === qx.id)?.status, 'BERHASIL');
    assert.equal(res.hasil.find((h) => h.id === qz.id)?.status, 'DILEWATI');
    assert.equal((await prisma.postComment.findUniqueOrThrow({ where: { id: x.comment.id } })).status, 'REMOVED');
    assert.equal((await prisma.postComment.findUniqueOrThrow({ where: { id: z.comment.id } })).status, 'APPROVED');
    const ok = await moderation.bulkReview([qx.id, qy.id], 'APPROVE', undefined, adminA.id);
    assert.equal(ok.berhasil, 1); // qx sudah diputus
    assert.equal(ok.hasil.find((h) => h.id === qx.id)?.alasan, 'Laporan sudah diputuskan');
  });

  it('A4-D8: lapor komentar masuk antrean; ganda dari pelapor sama tidak menggandakan; bukan anggota / komentar tersembunyi ditolak', async () => {
    const a = await postWithComment(kA.id, anggotaA);
    const item = await feed.reportComment(a.comment.id, pengurusA.auth, { reason: 'komentar kasar' });
    track.queue.push(item.id);
    assert.equal(item.targetType, 'COMMENT');
    assert.equal(item.targetId, a.comment.id);
    assert.equal(item.status, 'PENDING');
    assert.equal(item.reportedById, pengurusA.user);
    const dup = await feed.reportComment(a.comment.id, pengurusA.auth, { reason: 'komentar kasar' });
    assert.equal(dup.id, item.id);
    await rejectsWith(feed.reportComment(a.comment.id, outsider.auth, { reason: 'kasar sekali' }), ForbiddenException);
    await rejectsWith(feed.reportComment('tidak-ada', anggotaA.auth, { reason: 'kasar sekali' }), NotFoundException);
    await prisma.postComment.update({ where: { id: a.comment.id }, data: { status: 'REMOVED' } });
    await rejectsWith(feed.reportComment(a.comment.id, anggotaA.auth, { reason: 'kasar sekali' }), NotFoundException);
    // muncul di antrean Admin
    const q = await moderation.listQueue('PENDING', 'COMMENT', 1, 100, adminA.id, { komunitasId: kA.id });
    assert.ok(q.items.some((i) => i.id === item.id));
  });
});

describe('A4 Pengetahuan', () => {
  it('owner=PUSAT|KOMUNITAS + komunitasId + pagar wilayah di daftar dan detail', async () => {
    const pusat = await newArticle(superAdmin);
    const artA = await newArticle(pengurusA.auth);
    const artC = await newArticle(pengurusC.auth);
    const list = (q: Record<string, unknown>, u: Auth) => knowledge.list({ includeUnpublished: true, pageSize: 100, ...q } as never, u);
    const ids = (r: { items: object[] }) => r.items.map((i) => (i as { id: string }).id);

    const komunitasOnly = ids(await list({ owner: 'KOMUNITAS' }, superAdmin));
    assert.ok(komunitasOnly.includes(artA.id) && komunitasOnly.includes(artC.id) && !komunitasOnly.includes(pusat.id));
    const pusatOnly = ids(await list({ owner: 'PUSAT' }, superAdmin));
    assert.ok(pusatOnly.includes(pusat.id) && !pusatOnly.includes(artA.id));
    const byK = ids(await list({ komunitasId: kC.id }, superAdmin));
    assert.ok(byK.includes(artC.id) && !byK.includes(artA.id));

    // Admin Wilayah: pusat + komunitas sewilayah, tidak melihat komunitas lain
    const scoped = ids(await list({}, adminA));
    assert.ok(scoped.includes(pusat.id) && scoped.includes(artA.id) && !scoped.includes(artC.id));
    await rejectsWith(list({ komunitasId: kC.id }, adminA), ForbiddenException);
    await rejectsWith(knowledge.findBySlug(artC.slug, adminA), ForbiddenException);
    assert.equal(((await knowledge.findBySlug(artA.slug, adminA)) as { id: string }).id, artA.id);
    // jalur baca anggota/admin non-kelola juga dipagari
    const readScoped = ids(await knowledge.list({ pageSize: 100 } as never, adminA));
    assert.ok(!readScoped.includes(artC.id));
  });

  it('Admin arsipkan konten komunitas: alasan wajib + audit byAdmin + notifikasi Pengurus; wilayah lain 403; konten pusat tanpa alasan', async () => {
    const artA = await newArticle(pengurusA.auth);
    await rejectsWith(knowledge.setStatus(artA.id, { status: 'ARSIP' }, adminA), BadRequestException);
    await rejectsWith(knowledge.setStatus(artA.id, { status: 'ARSIP', reason: REASON }, adminOther), ForbiddenException);
    const before = (await adminChangeNotifs(pengurusA.user)).length;
    const res = await knowledge.setStatus(artA.id, { status: 'ARSIP', reason: REASON }, adminA);
    assert.equal(res.status, 'ARSIP');
    const au = (await auditOf(artA.id, 'KNOWLEDGE_ARTICLE_ARCHIVED'))[0];
    assert.equal(au.komunitasId, kA.id);
    assert.equal((au.diff as { byAdmin?: boolean; reason?: string }).byAdmin, true);
    assert.equal((au.diff as { reason?: string }).reason, REASON);
    assert.equal((await adminChangeNotifs(pengurusA.user)).length, before + 1);

    // lewat update dengan status ARSIP juga wajib alasan
    const art2 = await newArticle(pengurusA.auth);
    await rejectsWith(knowledge.update(art2.id, { status: 'ARSIP' } as never, adminA), BadRequestException);
    await knowledge.update(art2.id, { status: 'ARSIP', reason: REASON } as never, adminA);
    assert.equal((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: art2.id } })).status, 'ARSIP');

    const pusat = await newArticle(superAdmin);
    assert.equal((await knowledge.setStatus(pusat.id, { status: 'ARSIP' }, superAdmin)).status, 'ARSIP');
    // Pengurus mengarsipkan kontennya sendiri tanpa alasan (perilaku lama)
    const own = await newArticle(pengurusA.auth);
    assert.equal((await knowledge.setStatus(own.id, { status: 'ARSIP' }, pengurusA.auth)).status, 'ARSIP');
  });

  it('hapus konten: Admin DITOLAK untuk konten komunitas (A4-D6), boleh untuk konten pusat; Pengurus tetap boleh hapus kontennya', async () => {
    const artA = await newArticle(pengurusA.auth);
    await knowledge.setStatus(artA.id, { status: 'ARSIP', reason: REASON }, adminA);
    for (const a of [adminA, superAdmin]) {
      await assert.rejects(knowledge.remove(artA.id, a), (e: unknown) => {
        assert.ok(e instanceof ForbiddenException);
        assert.match(e.message, /Konten komunitas hanya dapat diarsipkan Admin, bukan dihapus\./);
        return true;
      });
    }
    assert.ok(await prisma.knowledgeArticle.findUnique({ where: { id: artA.id } }));
    assert.deepEqual(await knowledge.remove(artA.id, pengurusA.auth), { deleted: true, id: artA.id });

    const pusat = await newArticle(superAdmin);
    await knowledge.setStatus(pusat.id, { status: 'ARSIP' }, superAdmin);
    await rejectsWith(knowledge.remove(pusat.id, adminA), ForbiddenException);
    assert.deepEqual(await knowledge.remove(pusat.id, superAdmin), { deleted: true, id: pusat.id });
  });

  it('draf konten komunitas buatan Admin: Pengurus pemilik melihat, diberi tahu, dan menayangkan; komunitas lain dan warga tidak', async () => {
    const draf = await newArticle(adminA, { status: 'DRAFT', komunitasId: kA.id });
    const terlihat = async (u: Auth) =>
      (await knowledge.list({ includeUnpublished: true, pageSize: 100 } as never, u)).items.some(
        (i) => (i as { slug: string }).slug === draf.slug
      );
    assert.equal(await terlihat(pengurusA.auth), true);
    assert.equal(await terlihat(pengurusC.auth), false);
    assert.equal((await knowledge.findBySlug(draf.slug, pengurusA.auth)).slug, draf.slug);
    await assert.rejects(() => knowledge.findBySlug(draf.slug, pengurusC.auth));
    const kabar = (await notifFor(pengurusA.auth.id)).filter((n) => (n.metadata as { articleId?: string } | null)?.articleId === draf.id);
    assert.equal(kabar.length, 1);
    assert.match(kabar[0].body, /draf baru/);
    assert.equal((await knowledge.setStatus(draf.id, { status: 'TAYANG' }, pengurusA.auth)).status, 'TAYANG');

    // Konten yang langsung ditayangkan dan draf buatan Pengurus sendiri tidak mengirim kabar draf.
    const milikSendiri = await newArticle(pengurusA.auth, { status: 'DRAFT' });
    assert.equal(
      (await notifFor(pengurusA.auth.id)).some((n) => (n.metadata as { articleId?: string } | null)?.articleId === milikSendiri.id),
      false
    );
  });

  it('PATCH articles/bulk-status: hanya konten pusat; konten komunitas dilewati; non-Admin 403', async () => {
    const p1 = await newArticle(superAdmin);
    const p2 = await newArticle(superAdmin);
    const k1 = await newArticle(pengurusA.auth);
    await rejectsWith(knowledge.bulkStatus({ ids: [p1.id], status: 'ARSIP' }, pengurusA.auth), ForbiddenException);
    const res = await knowledge.bulkStatus({ ids: [p1.id, p2.id, k1.id, 'tidak-ada'], status: 'ARSIP' }, superAdmin);
    assert.equal(res.total, 4);
    assert.equal(res.berhasil, 2);
    assert.equal(res.dilewati, 2);
    assert.equal(res.hasil.find((h) => h.id === k1.id)?.status, 'DILEWATI');
    assert.equal((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: k1.id } })).status, 'TAYANG');
    await rejectsWith(knowledge.bulkStatus({ ids: [p1.id], status: 'TAYANG' }, adminA), ForbiddenException);
    const pub = await knowledge.bulkStatus({ ids: [p1.id, p2.id], status: 'TAYANG' }, superAdmin);
    assert.equal(pub.berhasil, 2);
  });

  it('PATCH faq/order: urutan tersimpan, hanya FAQ, hanya Admin, tercatat di audit', async () => {
    const f1 = await newArticle(superAdmin, { kind: 'FAQ' });
    const f2 = await newArticle(superAdmin, { kind: 'FAQ' });
    const art = await newArticle(superAdmin);
    await rejectsWith(knowledge.reorderFaq([{ id: f1.id, sortOrder: 1 }], pengurusA.auth), ForbiddenException);
    await rejectsWith(knowledge.reorderFaq([{ id: f1.id, sortOrder: 1 }], adminA), ForbiddenException);
    await rejectsWith(knowledge.reorderFaq([{ id: art.id, sortOrder: 1 }], superAdmin), BadRequestException);
    await rejectsWith(knowledge.reorderFaq([{ id: f1.id, sortOrder: -1 }], superAdmin), BadRequestException);
    await rejectsWith(knowledge.reorderFaq([], superAdmin), BadRequestException);
    assert.deepEqual(
      await knowledge.reorderFaq(
        [
          { id: f1.id, sortOrder: 7 },
          { id: f2.id, sortOrder: 3 }
        ],
        superAdmin
      ),
      { updated: 2 }
    );
    assert.equal((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: f1.id } })).sortOrder, 7);
    assert.equal((await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: f2.id } })).sortOrder, 3);
    assert.ok((await prisma.auditLog.count({ where: { actorId: superAdmin.id, action: 'KNOWLEDGE_FAQ_REORDERED' } })) >= 1);
  });

  it('konten pusat dan FAQ baca saja untuk Admin Wilayah; konten komunitas sewilayah tetap boleh, tidak bisa dijadikan pusat atau dipindah ke luar wilayah', async () => {
    const pusat = await newArticle(superAdmin);
    const faq = await newArticle(superAdmin, { kind: 'FAQ' });
    assert.equal(((await knowledge.findBySlug(pusat.slug, adminA)) as { id: string }).id, pusat.id);
    for (const id of [pusat.id, faq.id]) {
      await rejectsWith(knowledge.update(id, { title: 'Judul baru' } as never, adminA), ForbiddenException);
      for (const status of ['DRAFT', 'ARSIP'] as const) await rejectsWith(knowledge.setStatus(id, { status }, adminA), ForbiddenException);
    }
    await rejectsWith(newArticle(adminA), ForbiddenException);
    await rejectsWith(newArticle(adminA, { kind: 'FAQ' }), ForbiddenException);
    await rejectsWith(newArticle(adminA, { kind: 'FAQ', komunitasId: kA.id }), ForbiddenException);
    await rejectsWith(newArticle(adminA, { komunitasId: kC.id }), ForbiddenException);

    const milikA = await newArticle(adminA, { komunitasId: kA.id });
    await rejectsWith(knowledge.update(milikA.id, { komunitasId: '' } as never, adminA), ForbiddenException);
    await rejectsWith(knowledge.update(milikA.id, { komunitasId: kC.id } as never, adminA), ForbiddenException);
    await rejectsWith(knowledge.update(milikA.id, { kind: 'FAQ' } as never, adminA), ForbiddenException);
    assert.equal((await knowledge.update(milikA.id, { title: 'Judul komunitas' } as never, adminA)).title, 'Judul komunitas');
  });

  it('buat, ubah, tayang, kembali ke draf, dan arsip konten pusat tercatat di audit; tanpa perubahan tidak dicatat; Pengurus tidak dicatat sebagai Admin', async () => {
    const a = await newArticle(superAdmin, { status: 'DRAFT' });
    const satu = async (action: string) => {
      const rows = await auditOf(a.id, action);
      assert.equal(rows.length, 1, action);
      assert.equal(rows[0].actorId, superAdmin.id);
      return rows[0].diff as { byAdmin?: boolean; fields?: string[]; status?: unknown };
    };
    assert.equal((await satu('KNOWLEDGE_ARTICLE_CREATED')).byAdmin, true);
    await knowledge.update(a.id, { title: 'Judul diperbarui' } as never, superAdmin);
    assert.deepEqual((await satu('KNOWLEDGE_ARTICLE_UPDATED')).fields, ['title']);
    await knowledge.update(a.id, { title: 'Judul diperbarui', wasteCodes: [], tags: [] } as never, superAdmin);
    await satu('KNOWLEDGE_ARTICLE_UPDATED');
    await knowledge.setStatus(a.id, { status: 'TAYANG' }, superAdmin);
    await knowledge.setStatus(a.id, { status: 'TAYANG' }, superAdmin);
    assert.deepEqual((await satu('KNOWLEDGE_ARTICLE_PUBLISHED')).status, { from: 'DRAFT', to: 'TAYANG' });
    await knowledge.setStatus(a.id, { status: 'DRAFT' }, superAdmin);
    assert.deepEqual((await satu('KNOWLEDGE_ARTICLE_DRAFTED')).status, { from: 'TAYANG', to: 'DRAFT' });
    await knowledge.update(a.id, { status: 'ARSIP' } as never, superAdmin);
    assert.deepEqual((await satu('KNOWLEDGE_ARTICLE_ARCHIVED')).status, { from: 'DRAFT', to: 'ARSIP' });

    const own = await newArticle(pengurusA.auth);
    assert.equal(await prisma.auditLog.count({ where: { entityId: own.id } }), 0);
  });

  it('GET summary: hitungan per status dan pemilik; Admin Wilayah hanya wilayahnya; anggota 403', async () => {
    await newArticle(pengurusC.auth, { status: 'DRAFT' });
    const s = await knowledge.summary(adminA);
    const direct = await prisma.knowledgeArticle.count({ where: { komunitas: { kecamatan: KEC } } });
    assert.equal(s.komunitas.total, direct);
    assert.equal(s.total, s.pusat.total + s.komunitas.total);
    assert.equal(s.perStatus.TAYANG, s.pusat.TAYANG + s.komunitas.TAYANG);
    const sup = await knowledge.summary(superAdmin);
    assert.ok(sup.komunitas.total >= s.komunitas.total + 1);
    assert.equal(sup.komunitas.DRAFT >= 1, true);
    await rejectsWith(knowledge.summary(anggotaA.auth), ForbiddenException);
  });
});

describe('A4 Katalog komunitas dibuat Admin', () => {
  it('Admin tambah jenis katalog komunitas: alasan wajib, audit byAdmin, notifikasi Pengurus; katalog acuan tidak berubah', async () => {
    const cat = new WasteCatalogService(prisma);
    const dto = (extra: Record<string, unknown> = {}) =>
      ({
        komunitasId: kA.id,
        sku: `A4C-${sfx}-${randomUUID().slice(0, 5)}`,
        name: 'Jenis uji',
        category: 'PLASTIK',
        uom: 'KG',
        currentPrice: 1000,
        ...extra
      }) as never;
    await rejectsWith(cat.create(dto(), adminA), BadRequestException);
    await rejectsWith(cat.create(dto({ reason: 'abc' }), adminA), BadRequestException);
    await rejectsWith(cat.create(dto({ reason: 'x'.repeat(301) }), adminA), BadRequestException);
    await rejectsWith(cat.create(dto({ reason: REASON }), adminOther), ForbiddenException);
    const before = (await adminChangeNotifs(pengurusA.user)).length;
    const created = await cat.create(dto({ reason: REASON }), adminA);
    const d = (await auditOf(created.id, 'CATALOG_ITEM_CREATED'))[0].diff as { byAdmin?: boolean; reason?: string };
    assert.equal(d.byAdmin, true);
    assert.equal(d.reason, REASON);
    assert.equal((await adminChangeNotifs(pengurusA.user)).length, before + 1);

    // Pengurus: tanpa alasan, tanpa byAdmin
    const own = await cat.create(dto(), pengurusA.auth);
    assert.equal(((await auditOf(own.id, 'CATALOG_ITEM_CREATED'))[0].diff as { byAdmin?: boolean }).byAdmin, undefined);

    // Katalog acuan (komunitasId null): perilaku lama, Super Admin tanpa alasan; Admin Wilayah 403
    const sku = `A4R-${sfx}`;
    const ref = await cat.create({ sku, name: 'Acuan uji', category: 'PLASTIK', uom: 'KG' } as never, superAdmin);
    assert.equal(ref.komunitasId, null);
    await prisma.wasteCatalogItem.delete({ where: { id: ref.id } });
    await rejectsWith(cat.create({ sku: `${sku}b`, name: 'x', category: 'PLASTIK', uom: 'KG' } as never, adminA), ForbiddenException);
  });
});

describe('A4 Aturan poin', () => {
  it('PUT point-rules: REGIONAL_ADMIN (dengan atau tanpa wilayah) 403, bukan Super Admin', async () => {
    const svc = new PointRulesService(prisma);
    const cur = await svc.get();
    const dto = { pointsPerKg: cur.pointsPerKg, keaktifanPoints: cur.keaktifanPoints, eventPoints: cur.eventPoints };
    await rejectsWith(svc.update(dto, adminA.id), ForbiddenException);
    await rejectsWith(svc.update(dto, adminOther.id), ForbiddenException);
    await rejectsWith(svc.update(dto, (await admin('REGIONAL_ADMIN')).id), ForbiddenException);
    await rejectsWith(svc.update(dto, anggotaA.user), ForbiddenException);
  });
});
