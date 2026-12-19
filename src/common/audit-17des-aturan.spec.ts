/**
 * Audit 17 Des 2026 (sisi BE), bagian dengan database: L1/M5 pencairan hanya Pengurus + alasan tolak wajib, M1/S5 anggota nonaktif
 * membaca saja, L7 event belum mulai, M13 sematan hanya Pengumuman, K1 media feed, S1 profil peringkat, M7 pulihkan post, N5 notifikasi
 * pulihkan komentar, N4 audit undangan, K8 entityId unggahan feed. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:audit-17des (lewat pembungkus uji).
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { toAuthUser } from '../auth/auth-user.mapper';
import { AuthService } from '../auth/auth.service';
import { CommunityFeedService } from '../community-feed/community-feed.service';
import { EventsService } from '../events/events.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import { MediaController } from '../media/media.controller';
import { ModerationService } from '../moderation/moderation.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { SavingsService } from '../savings/savings.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  fakeConfig,
  makeDeposit,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';

let prisma: PrismaService;
let savings: SavingsService;
let feed: CommunityFeedService;
let moderation: ModerationService;
let events: EventsService;
let komunitasSvc: KomunitasService;
let leaderboard: LeaderboardService;
const notif: { userId: string; title: string }[] = [];
const komunitasIds: string[] = [];
const userIds: string[] = [];
const eventIds: string[] = [];
const cfg = fakeConfig({ APP_PUBLIC_URL: 'http://localhost:3333', API_PORT: '3333' });

before(async () => {
  prisma = await createTestPrisma();
  const notifier = {
    notify: async (userId: string, _type: string, title: string) => {
      notif.push({ userId, title });
    }
  };
  savings = new SavingsService(prisma, fakeConfig({ SAVINGS_LEDGER_WRITE: 'true' }), notifier as never);
  feed = new CommunityFeedService(prisma, notifier as never, cfg);
  moderation = new ModerationService(prisma, notifier as never, feed);
  events = new EventsService(prisma, new EventEmitter2(), new PointRulesService(prisma));
  const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  komunitasSvc = new KomunitasService(prisma, auth, notifier as never, { syncCatalogWithFacilities: async () => undefined } as never);
  leaderboard = new LeaderboardService(prisma);
});

after(async () => {
  await prisma.eventParticipant.deleteMany({ where: { eventId: { in: eventIds } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ komunitasId: { in: komunitasIds } }, { entityId: { in: eventIds } }] } });
  await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
  await prisma.savingsWithdrawalRequest.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
  await prisma.komunitasInvitation.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
  await prisma.postComment.deleteMany({ where: { post: { komunitasId: { in: komunitasIds } } } });
  await prisma.communityPost.deleteMany({ where: { OR: [{ komunitasId: { in: komunitasIds } }, { authorId: { in: userIds } }] } });
  await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: userIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

type Role = 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';

/** Sama dengan JwtStrategy.validate: semua status keanggotaan dimuat, toAuthUser memisahkan aktif dan nonaktif. */
async function sesi(userId: string): Promise<AuthUser> {
  const u = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: { globalRoles: true, memberships: { include: { komunitas: { select: { name: true, verificationStatus: true } } } } }
  });
  return toAuthUser(u as never);
}

async function orang(komunitasId: string, role: Role) {
  const user = await makeUser(prisma);
  userIds.push(user.id);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: await sesi(user.id) };
}

async function adminGlobal(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN' = 'SUPER_ADMIN') {
  const user = await makeUser(prisma);
  userIds.push(user.id);
  await prisma.globalRoleAssignment.create({ data: { userId: user.id, role } });
  return { user, auth: await sesi(user.id) };
}

async function adegan() {
  const k = await makeKomunitas(prisma, 0);
  // Komunitas fixture berstatus PENDING; sesi (toAuthUser) hanya memuat komunitas yang sudah disetujui.
  await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'APPROVED' } });
  komunitasIds.push(k.id);
  const anggota = await orang(k.id, 'ANGGOTA');
  const petugas = await orang(k.id, 'PETUGAS');
  const pengurus = await orang(k.id, 'PENGURUS');
  return { k, anggota, petugas, pengurus };
}

async function saldo(membershipId: string, amount: number) {
  await prisma.$transaction((tx) => savings.appendEntry(tx, { membershipId, type: 'SALDO_AWAL', amount }));
}

describe('L1/M5: pencairan hanya Pengurus, alasan tolak wajib', () => {
  it('petugas_tidak_bisa_melihat_atau_memproses_pengajuan_dan_tidak_diberi_notifikasi', async () => {
    const s = await adegan();
    await saldo(s.anggota.m.id, 100_000);
    notif.length = 0;
    const req = await savings.createWithdrawalRequest(s.anggota.auth, s.anggota.m.id, { amount: 20_000 });
    assert.ok(
      notif.some((n) => n.userId === s.pengurus.user.id),
      'Pengurus diberi tahu'
    );
    assert.ok(!notif.some((n) => n.userId === s.petugas.user.id), 'Petugas tidak diberi tahu');

    await assert.rejects(savings.resolveWithdrawalRequest(s.petugas.auth, req.id, { status: 'APPROVED' }), ForbiddenException);
    await assert.rejects(
      savings.resolveWithdrawalRequest(s.petugas.auth, req.id, { status: 'REJECTED', reason: 'tidak boleh' }),
      ForbiddenException
    );
    await assert.rejects(savings.listKomunitasWithdrawalRequests(s.petugas.auth, s.k.id), ForbiddenException);
    await assert.rejects(savings.listKomunitasWithdrawalRequests(s.anggota.auth, s.k.id), ForbiddenException);
    const daftar = await savings.listKomunitasWithdrawalRequests(s.pengurus.auth, s.k.id);
    assert.equal(daftar.length, 1);
    const row = await prisma.savingsWithdrawalRequest.findUniqueOrThrow({ where: { id: req.id } });
    assert.equal(row.status, 'PENDING', 'pengajuan tidak berubah');
  });

  it('pengurus_komunitas_lain_ditolak_dan_admin_global_boleh_melihat_daftar', async () => {
    const s = await adegan();
    const lain = await adegan();
    await assert.rejects(savings.listKomunitasWithdrawalRequests(lain.pengurus.auth, s.k.id), ForbiddenException);
    const admin = await adminGlobal();
    assert.ok(Array.isArray(await savings.listKomunitasWithdrawalRequests(admin.auth, s.k.id)));
  });

  it('tolak_tanpa_alasan_400_alasan_dipangkas_1_300_dan_pengurus_bisa_setujui', async () => {
    const s = await adegan();
    await saldo(s.anggota.m.id, 100_000);
    const a = await savings.createWithdrawalRequest(s.anggota.auth, s.anggota.m.id, { amount: 10_000 });
    for (const reason of [undefined, '', '   ']) {
      await assert.rejects(savings.resolveWithdrawalRequest(s.pengurus.auth, a.id, { status: 'REJECTED', reason }), BadRequestException);
    }
    await assert.rejects(
      savings.resolveWithdrawalRequest(s.pengurus.auth, a.id, { status: 'REJECTED', reason: 'x'.repeat(301) }),
      BadRequestException
    );
    assert.equal((await prisma.savingsWithdrawalRequest.findUniqueOrThrow({ where: { id: a.id } })).status, 'PENDING');
    const ok = await savings.resolveWithdrawalRequest(s.pengurus.auth, a.id, { status: 'REJECTED', reason: '  Data belum lengkap  ' });
    assert.equal(ok.status, 'REJECTED');
    assert.equal(ok.rejectionReason, 'Data belum lengkap');

    const b = await savings.createWithdrawalRequest(s.anggota.auth, s.anggota.m.id, { amount: 10_000 });
    assert.equal((await savings.resolveWithdrawalRequest(s.pengurus.auth, b.id, { status: 'APPROVED' })).status, 'APPROVED');
  });
});

describe('M1/S5: anggota nonaktif membaca saja', () => {
  async function nonaktif() {
    const s = await adegan();
    await saldo(s.anggota.m.id, 52_400);
    const dep = await makeDeposit(prisma, {
      komunitasId: s.k.id,
      petugasMembershipId: s.petugas.m.id,
      anggotaMembershipId: s.anggota.m.id
    });
    const lain = await orang(s.k.id, 'ANGGOTA');
    await makeDeposit(prisma, { komunitasId: s.k.id, petugasMembershipId: s.petugas.m.id, anggotaMembershipId: lain.m.id });
    await komunitasSvc.updateMemberStatus(s.k.id, s.anggota.m.id, { status: 'INACTIVE', reason: 'Pindah rumah' } as never, s.pengurus.auth);
    return { ...s, dep, lain, auth: await sesi(s.anggota.user.id) };
  }

  it('auth_me_memuat_inactiveMemberships_dan_memberships_hanya_aktif', async () => {
    const s = await nonaktif();
    assert.deepEqual(s.auth.memberships, []);
    assert.equal(s.auth.inactiveMemberships?.length, 1);
    const im = s.auth.inactiveMemberships![0];
    assert.equal(im.membershipId, s.anggota.m.id);
    assert.equal(im.komunitasId, s.k.id);
    assert.equal(im.komunitasName, s.k.name);
    assert.equal(im.role, 'ANGGOTA');
    assert.equal(im.memberCode, s.anggota.m.memberCode);
    assert.equal(im.deactivatedReason, 'Pindah rumah');
    assert.match(im.deactivatedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
  });

  it('saldo_buku_poin_riwayat_setoran_dan_pengajuan_milik_sendiri_bisa_dibaca', async () => {
    const s = await nonaktif();
    await savings.assertAccess(s.auth, s.anggota.m.id);
    assert.equal((await savings.getBalance(s.anggota.m.id)).balance, 52_400);
    assert.equal((await savings.getLedger(s.anggota.m.id)).items.length, 1);
    assert.deepEqual(await savings.listMemberWithdrawalRequests(s.anggota.m.id), []);
    await new PointsWalletService(prisma).assertAccess(s.auth, s.anggota.m.id);

    const { service } = buildWasteService(prisma);
    const hasil = await service.findMany({ komunitasId: s.k.id } as never, s.auth);
    assert.deepEqual(
      hasil.items.map((t) => t.id),
      [s.dep.id],
      'hanya setoran miliknya sendiri'
    );
    const lintas = await service.findMany({ anggotaMembershipId: s.anggota.m.id } as never, s.auth);
    assert.equal((lintas.items as unknown[]).length, 1);
    await assert.rejects(service.findMany({ anggotaMembershipId: s.lain.m.id } as never, s.auth), ForbiddenException);
    assert.equal((await service.findOne(s.dep.id, s.auth)).id, s.dep.id, 'detail setoran sendiri');
  });

  it('buku_dan_poin_orang_lain_tetap_tertutup_untuk_anggota_nonaktif', async () => {
    const s = await nonaktif();
    await assert.rejects(savings.assertAccess(s.auth, s.lain.m.id), ForbiddenException);
    await assert.rejects(new PointsWalletService(prisma).assertAccess(s.auth, s.lain.m.id), ForbiddenException);
  });

  it('aksi_tulis_ditolak_oleh_service_walau_guard_terlewati', async () => {
    const s = await nonaktif();
    await assert.rejects(savings.createWithdrawalRequest(s.auth, s.anggota.m.id, { amount: 1000 }), ForbiddenException);
    await assert.rejects(feed.createPost(s.auth, { komunitasId: s.k.id, content: 'halo' } as never), ForbiddenException);
  });
});

describe('L7: kehadiran dan poin event hanya setelah event mulai', () => {
  it('centang_hadir_dan_bagikan_poin_ditolak_sebelum_mulai_dan_lolos_sesudahnya', async () => {
    const s = await adegan();
    const ev = await prisma.event.create({
      data: {
        title: 'Event uji L7',
        description: 'x',
        startsAt: new Date(Date.now() + 3_600_000),
        pointsReward: 5,
        komunitasId: s.k.id,
        createdById: s.pengurus.user.id
      }
    });
    eventIds.push(ev.id);
    const p = await prisma.eventParticipant.create({ data: { eventId: ev.id, membershipId: s.anggota.m.id } });

    await assert.rejects(events.setParticipantQualification(ev.id, p.id, true, s.pengurus.auth), /belum dimulai/);
    assert.equal((await prisma.eventParticipant.findUniqueOrThrow({ where: { id: p.id } })).qualifiedAt, null);
    await assert.rejects(events.awardPoints(ev.id, s.pengurus.user.id, s.pengurus.auth), /belum dimulai/);
    assert.equal((await prisma.event.findUniqueOrThrow({ where: { id: ev.id } })).pointsAwardedAt, null);

    await prisma.event.update({ where: { id: ev.id }, data: { startsAt: new Date(Date.now() - 60_000) } });
    const q = await events.setParticipantQualification(ev.id, p.id, true, s.pengurus.auth);
    assert.ok(q.qualifiedAt);
    const hasil = await events.awardPoints(ev.id, s.pengurus.user.id, s.pengurus.auth);
    assert.equal(hasil.awardedCount, 1);
  });
});

describe('M13 + K1 + K2: feed', () => {
  it('sematkan_hanya_pengumuman_dan_lepas_sematan_tetap_boleh', async () => {
    const s = await adegan();
    const kabar = await prisma.communityPost.create({
      data: { komunitasId: s.k.id, authorId: s.anggota.user.id, content: 'kabar', postType: 'KABAR_WARGA' }
    });
    const info = await prisma.communityPost.create({
      data: { komunitasId: s.k.id, authorId: s.pengurus.user.id, content: 'info', postType: 'PENGUMUMAN' }
    });
    await assert.rejects(feed.setPinned(kabar.id, true, s.pengurus.auth), /Hanya Pengumuman/);
    assert.equal((await prisma.communityPost.findUniqueOrThrow({ where: { id: kabar.id } })).pinnedAt, null);
    assert.equal((await feed.setPinned(info.id, true, s.pengurus.auth)).isPinned, true);
    // data lama: kabar yang sudah tersemat tetap bisa dilepas
    await prisma.communityPost.update({ where: { id: kabar.id }, data: { pinnedAt: new Date() } });
    assert.equal((await feed.setPinned(kabar.id, false, s.pengurus.auth)).isPinned, false);
  });

  it('mediaUrls_maks_4_dan_hanya_url_feed_milik_sistem', async () => {
    const s = await adegan();
    const ok = (n: number) => `http://localhost:3333/uploads/feed/${s.k.id}/2026-12-17/${n}-ab12cd-foto.jpg`;
    const buat = (mediaUrls: string[]) => feed.createPost(s.anggota.auth, { komunitasId: s.k.id, content: 'halo', mediaUrls } as never);
    for (const buruk of [['javascript:alert(1)'], ['http://evil.test/x.png'], [ok(1), 'http://evil.test/x.png'], [1, 2, 3, 4, 5].map(ok)]) {
      await assert.rejects(buat(buruk), BadRequestException, JSON.stringify(buruk));
    }
    assert.equal(await prisma.communityPost.count({ where: { komunitasId: s.k.id } }), 0, 'tidak ada post tersimpan');
    const post = await buat([1, 2, 3, 4].map(ok));
    assert.equal(post.mediaUrls.length, 4);
    await assert.rejects(feed.updatePost(post.id, s.anggota.auth, { mediaUrls: ['javascript:alert(1)'] }), BadRequestException);
    const diubah = await feed.updatePost(post.id, s.anggota.auth, { mediaUrls: [ok(9)] });
    assert.deepEqual(diubah.mediaUrls, [ok(9)]);
  });
});

describe('K8: entityId unggahan feed', () => {
  it('hanya_id_sendiri_atau_komunitas_yang_diikuti', async () => {
    const s = await adegan();
    const lain = await adegan();
    const saved: string[][] = [];
    const media = {
      assertValidImage: () => undefined,
      saveUpload: async (_f: unknown, ...p: string[]) => (saved.push(p), { url: 'u', key: 'k' })
    };
    const ctl = new MediaController(media as never);
    const file = { buffer: Buffer.alloc(0) } as never;
    const up = (entityId: string, user: AuthUser) => ctl.upload(file, { folder: 'feed', entityId } as never, user);
    await up(s.k.id, s.anggota.auth);
    await up(s.anggota.user.id, s.anggota.auth);
    await assert.rejects(
      Promise.resolve().then(() => up(lain.k.id, s.anggota.auth)),
      ForbiddenException
    );
    await assert.rejects(
      Promise.resolve().then(() => up('post-orang-lain', s.anggota.auth)),
      ForbiddenException
    );
    assert.equal(saved.length, 2);
    const admin = await adminGlobal();
    await up(lain.k.id, admin.auth);
  });
});

describe('S1: profil peringkat anggota', () => {
  it('hanya_sesama_komunitas_staf_diri_sendiri_dan_admin', async () => {
    const s = await adegan();
    const lain = await adegan();
    const target = s.anggota.m.id;
    assert.equal((await leaderboard.getAnggotaProfile(s.petugas.auth, target)).membershipId, target, 'staf komunitas');
    assert.equal((await leaderboard.getAnggotaProfile(s.pengurus.auth, target)).membershipId, target);
    const rekan = await orang(s.k.id, 'ANGGOTA');
    assert.equal((await leaderboard.getAnggotaProfile(rekan.auth, target)).membershipId, target, 'sesama anggota');
    await assert.rejects(leaderboard.getAnggotaProfile(lain.anggota.auth, target), ForbiddenException);
    await assert.rejects(leaderboard.getAnggotaProfile(lain.pengurus.auth, target), ForbiddenException);
    const admin = await adminGlobal();
    assert.equal((await leaderboard.getAnggotaProfile(admin.auth, target)).membershipId, target);
    const tanpa = await makeUser(prisma);
    userIds.push(tanpa.id);
    await assert.rejects(leaderboard.getAnggotaProfile(await sesi(tanpa.id), target), ForbiddenException);
  });

  it('anggota_nonaktif_masih_melihat_profil_sendiri_tetapi_bukan_rekannya', async () => {
    const s = await adegan();
    const rekan = await orang(s.k.id, 'ANGGOTA');
    await komunitasSvc.updateMemberStatus(s.k.id, s.anggota.m.id, { status: 'INACTIVE', reason: 'Uji' } as never, s.pengurus.auth);
    const auth = await sesi(s.anggota.user.id);
    assert.equal((await leaderboard.getAnggotaProfile(auth, s.anggota.m.id)).membershipId, s.anggota.m.id);
    await assert.rejects(leaderboard.getAnggotaProfile(auth, rekan.m.id), ForbiddenException);
  });
});

describe('M7 + N5: pulihkan post dan komentar', () => {
  it('admin_menayangkan_kembali_post_tersembunyi_dengan_alasan_audit_dan_notifikasi', async () => {
    const s = await adegan();
    const admin = await adminGlobal();
    const post = await prisma.communityPost.create({
      data: {
        komunitasId: s.k.id,
        authorId: s.anggota.user.id,
        content: 'sempat disembunyikan',
        status: 'REMOVED',
        moderatedById: admin.user.id,
        moderatedAt: new Date(),
        moderationReason: 'Spam'
      }
    });
    await assert.rejects(moderation.restorePost(post.id, '', admin.user.id), BadRequestException);
    await assert.rejects(moderation.restorePost(post.id, 'abc', admin.user.id), BadRequestException);
    await assert.rejects(moderation.restorePost(post.id, 'x'.repeat(301), admin.user.id), BadRequestException);
    notif.length = 0;
    const r = await moderation.restorePost(post.id, 'Sudah ditinjau ulang, tidak melanggar', admin.user.id);
    assert.equal(r.status, 'APPROVED');
    const row = await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } });
    assert.equal(row.status, 'APPROVED');
    assert.equal(row.moderationReason, null);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { entityId: post.id, action: 'MODERATION_POST_RESTORE' } });
    assert.equal(audit.actorId, admin.user.id);
    assert.equal(audit.komunitasId, s.k.id);
    assert.ok(
      notif.some((n) => n.userId === s.anggota.user.id && /ditampilkan kembali/.test(n.title)),
      'penulis diberi tahu'
    );
    await assert.rejects(moderation.restorePost(post.id, 'Sekali lagi bukan tersembunyi', admin.user.id), ConflictException);
  });

  it('pemulihan_komentar_memberi_tahu_penulis', async () => {
    const s = await adegan();
    const post = await prisma.communityPost.create({ data: { komunitasId: s.k.id, authorId: s.pengurus.user.id, content: 'p' } });
    const kom = await prisma.postComment.create({ data: { postId: post.id, authorId: s.anggota.user.id, content: 'komentar' } });
    await feed.hideComment(kom.id, 'Melanggar aturan', s.pengurus.auth);
    notif.length = 0;
    await feed.unhideComment(kom.id, s.pengurus.auth);
    assert.ok(notif.some((n) => n.userId === s.anggota.user.id && /ditampilkan kembali/.test(n.title)));
  });
});

describe('N4: audit terima/tolak undangan', () => {
  it('accepted_dan_declined_tercatat_dengan_pelaku_penerima', async () => {
    const s = await adegan();
    for (const action of ['ACCEPT', 'DECLINE'] as const) {
      const target = await makeUser(prisma);
      userIds.push(target.id);
      const inv = (await komunitasSvc.addMember(
        s.k.id,
        { email: target.email, name: 'Calon', role: 'ANGGOTA' } as never,
        s.pengurus.user.id
      )) as {
        invitation: { id: string };
      };
      await komunitasSvc.respondInvitation(inv.invitation.id, { action } as never, { ...authUser(target.id, []), email: target.email });
      const e = await prisma.auditLog.findFirstOrThrow({
        where: {
          entityId: inv.invitation.id,
          action: action === 'ACCEPT' ? 'KOMUNITAS_INVITATION_ACCEPTED' : 'KOMUNITAS_INVITATION_DECLINED'
        }
      });
      assert.equal(e.actorId, target.id);
      assert.equal(e.komunitasId, s.k.id);
      assert.ok(!JSON.stringify(e.diff).includes(target.email));
    }
  });
});

describe('Review kode: pulihkan post hanya yang disembunyikan moderator, pencairan Admin tidak memproses', () => {
  it('post_dihapus_penulis_tidak_bisa_dipulihkan_admin_409', async () => {
    const s = await adegan();
    const admin = await adminGlobal();
    const post = await prisma.communityPost.create({
      data: { komunitasId: s.k.id, authorId: s.anggota.user.id, content: 'saya hapus sendiri' }
    });
    await feed.deletePostByAuthor(post.id, s.anggota.user.id);
    await assert.rejects(
      moderation.restorePost(post.id, 'Mau ditayangkan lagi', admin.user.id),
      (e: unknown) => e instanceof ConflictException && /dihapus oleh penulisnya/.test(e.message)
    );
    await assert.rejects(moderation.updatePost(post.id, { status: 'APPROVED' }, admin.user.id), ConflictException);
    assert.equal((await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } })).status, 'REMOVED');
  });

  it('post_disembunyikan_pengurus_feed_kelola_bisa_dipulihkan_admin', async () => {
    const s = await adegan();
    const admin = await adminGlobal();
    const post = await prisma.communityPost.create({
      data: { komunitasId: s.k.id, authorId: s.anggota.user.id, content: 'disembunyikan pengurus' }
    });
    await feed.hidePost(post.id, 'Melanggar aturan komunitas', s.pengurus.auth);
    const row = await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } });
    assert.equal(row.status, 'REMOVED');
    assert.equal(row.moderatedById, s.pengurus.user.id, 'penanda moderasi terisi');
    const r = await moderation.restorePost(post.id, 'Ditinjau ulang oleh Admin', admin.user.id);
    assert.equal(r.status, 'APPROVED');
  });

  it('admin_boleh_melihat_antrean_tetapi_tidak_memproses_pencairan', async () => {
    const s = await adegan();
    await saldo(s.anggota.m.id, 100_000);
    const req = await savings.createWithdrawalRequest(s.anggota.auth, s.anggota.m.id, { amount: 20_000 });
    const admin = await adminGlobal();
    assert.equal((await savings.listKomunitasWithdrawalRequests(admin.auth, s.k.id)).length, 1);
    for (const dto of [{ status: 'APPROVED' as const }, { status: 'REJECTED' as const, reason: 'Admin menolak' }]) {
      await assert.rejects(
        savings.resolveWithdrawalRequest(admin.auth, req.id, dto),
        (e: unknown) => e instanceof ForbiddenException && e.message === 'Pencairan diproses oleh Pengurus komunitas'
      );
    }
    assert.equal((await prisma.savingsWithdrawalRequest.findUniqueOrThrow({ where: { id: req.id } })).status, 'PENDING');
  });
});

describe('Review kode: query mentah non-string tidak menjadi 500', () => {
  it('previewPoints_menolak_array_objek_dan_kosong_dengan_400', async () => {
    const { service } = buildWasteService(prisma);
    for (const v of [['1', '2'], { a: '1' }, undefined, '', '  ', 'abc', '-1', '100001']) {
      await assert.rejects(service.previewPoints(v), BadRequestException, JSON.stringify(v));
    }
    const ok = await service.previewPoints('2.5');
    assert.equal(ok.weightKg, 2.5);
  });
});
