/**
 * PWA Anggota 1.0 (Feed): chip peran penulis, tipe post (Pengumuman hanya Pengurus), komentar disembunyikan pengelola sebagai placeholder
 * tanpa isi, dan akses ditolak lintas komunitas. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:feed-peran (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { toAuthUser } from '../auth/auth-user.mapper';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { CommunityFeedController } from './community-feed.controller';
import { CommunityFeedService } from './community-feed.service';

let prisma: PrismaService;
let feed: CommunityFeedController;
const komunitasIds: string[] = [];
const userIds: string[] = [];

async function actor(userId: string): Promise<AuthUser> {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: { globalRoles: true, memberships: { where: { status: 'ACTIVE' }, include: { komunitas: { select: { name: true } } } } }
  });
  return toAuthUser(user as never);
}

async function person(komunitasId: string, role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS') {
  const user = await makeUser(prisma);
  userIds.push(user.id);
  await makeMembership(prisma, user.id, komunitasId, role);
  return actor(user.id);
}

async function scene() {
  const k = await makeKomunitas(prisma);
  komunitasIds.push(k.id);
  const anggota = await person(k.id, 'ANGGOTA');
  const petugas = await person(k.id, 'PETUGAS');
  const pengurus = await person(k.id, 'PENGURUS');
  return { k, anggota, petugas, pengurus };
}

before(async () => {
  prisma = await createTestPrisma();
  feed = new CommunityFeedController(new CommunityFeedService(prisma));
});
after(async () => {
  await prisma.auditLog.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
  await prisma.communityPost.deleteMany({ where: { OR: [{ komunitasId: { in: komunitasIds } }, { authorId: { in: userIds } }] } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

type Item = { id: string; postType: string; authorRole: string | null };

describe('feed: tipe post dan chip peran', () => {
  it('pengumuman_hanya_pengurus_dan_bawaan_kabar_warga', async () => {
    const s = await scene();
    const umum = await feed.createPost(s.anggota, { komunitasId: s.k.id, content: 'Halo warga' });
    assert.equal(umum.postType, 'KABAR_WARGA');
    const kabarPetugas = await feed.createPost(s.petugas, { komunitasId: s.k.id, content: 'Kabar', postType: 'KABAR_WARGA' });
    assert.equal(kabarPetugas.postType, 'KABAR_WARGA');
    const info = await feed.createPost(s.pengurus, { komunitasId: s.k.id, content: 'Jadwal angkut', postType: 'PENGUMUMAN' });
    assert.equal(info.postType, 'PENGUMUMAN');

    await assert.rejects(feed.createPost(s.anggota, { komunitasId: s.k.id, content: 'x', postType: 'PENGUMUMAN' }), ForbiddenException);
    // Keputusan pemilik 7 Des 2026: Petugas boleh membuat Pengumuman.
    const infoPetugas = await feed.createPost(s.petugas, { komunitasId: s.k.id, content: 'Info petugas', postType: 'PENGUMUMAN' });
    assert.equal(infoPetugas.postType, 'PENGUMUMAN');
    // Pengurus komunitas lain tidak boleh membuat Pengumuman di komunitas ini (bukan anggota sama sekali).
    const lain = await scene();
    await assert.rejects(feed.createPost(lain.pengurus, { komunitasId: s.k.id, content: 'x', postType: 'PENGUMUMAN' }), ForbiddenException);
  });

  it('daftar_dan_detail_memuat_peran_penulis_dan_tipe', async () => {
    const s = await scene();
    const pAnggota = await feed.createPost(s.anggota, { komunitasId: s.k.id, content: 'A' });
    const pPetugas = await feed.createPost(s.petugas, { komunitasId: s.k.id, content: 'P' });
    const pPengurus = await feed.createPost(s.pengurus, { komunitasId: s.k.id, content: 'G', postType: 'PENGUMUMAN' });

    const items = (await feed.listPosts(s.anggota, { komunitasId: s.k.id })).items as Item[];
    const by = (id: string) => items.find((i) => i.id === id)!;
    assert.equal(by(pAnggota.id).authorRole, 'ANGGOTA');
    assert.equal(by(pPetugas.id).authorRole, 'PETUGAS');
    assert.equal(by(pPengurus.id).authorRole, 'PENGURUS');
    assert.equal(by(pPengurus.id).postType, 'PENGUMUMAN');
    assert.equal(by(pAnggota.id).postType, 'KABAR_WARGA');

    const detail = (await feed.getPost(pPengurus.id, s.anggota)) as unknown as Item;
    assert.equal(detail.authorRole, 'PENGURUS');
    assert.equal(detail.postType, 'PENGUMUMAN');
  });

  it('peran_tertinggi_dipakai_bila_penulis_punya_beberapa_keanggotaan', async () => {
    const s = await scene();
    const user = await makeUser(prisma);
    userIds.push(user.id);
    await makeMembership(prisma, user.id, s.k.id, 'ANGGOTA');
    await makeMembership(prisma, user.id, s.k.id, 'PENGURUS');
    const ganda = await actor(user.id);
    const p = await feed.createPost(ganda, { komunitasId: s.k.id, content: 'Ganda' });
    const detail = (await feed.getPost(p.id, s.anggota)) as unknown as Item;
    assert.equal(detail.authorRole, 'PENGURUS');
  });

  it('admin_tanpa_keanggotaan_tampil_sebagai_ADMIN', async () => {
    const s = await scene();
    const adminUser = await makeUser(prisma);
    userIds.push(adminUser.id);
    await prisma.globalRoleAssignment.create({ data: { userId: adminUser.id, role: 'SUPER_ADMIN' } });
    const post = await prisma.communityPost.create({ data: { komunitasId: s.k.id, authorId: adminUser.id, content: 'Dari admin' } });
    const detail = (await feed.getPost(post.id, s.anggota)) as unknown as Item;
    assert.equal(detail.authorRole, 'ADMIN');
  });
});

describe('feed: komentar disembunyikan', () => {
  it('placeholder_tanpa_isi_penulis_dan_alasan_moderasi_dan_hitungan_terpisah', async () => {
    const s = await scene();
    const p = await feed.createPost(s.pengurus, { komunitasId: s.k.id, content: 'Post' });
    const ok = await feed.addComment(p.id, s.anggota, { content: 'Komentar biasa' });
    const hidden = await feed.addComment(p.id, s.petugas, { content: 'Isi rahasia yang disembunyikan' });
    const reply = await feed.addComment(p.id, s.anggota, { content: 'Balasan tersembunyi', parentId: ok.id });
    await prisma.postComment.update({
      where: { id: hidden.id },
      data: { status: 'REMOVED', moderationReason: 'Alasan internal moderator' }
    });
    await prisma.postComment.update({ where: { id: reply.id }, data: { status: 'REMOVED' } });
    // PENDING tidak boleh dikirim sama sekali.
    const pending = await feed.addComment(p.id, s.anggota, { content: 'Menunggu' });
    await prisma.postComment.update({ where: { id: pending.id }, data: { status: 'PENDING' } });

    const detail = (await feed.getPost(p.id, s.anggota)) as unknown as {
      commentCount: number;
      hiddenCommentCount: number;
      comments: {
        id: string;
        isHidden: boolean;
        content?: string;
        author?: unknown;
        moderationReason?: unknown;
        hiddenText?: string;
        replies: { id: string; isHidden: boolean; content?: string }[];
      }[];
    };
    assert.equal(detail.commentCount, 1);
    assert.equal(detail.hiddenCommentCount, 2);
    assert.equal(detail.comments.length, 2, 'komentar biasa + placeholder; PENDING tidak ada');
    const ph = detail.comments.find((c) => c.id === hidden.id)!;
    assert.equal(ph.isHidden, true);
    assert.equal(ph.hiddenText, 'Komentar ini disembunyikan oleh pengelola.');
    assert.equal(ph.content, undefined);
    assert.equal(ph.author, undefined);
    assert.equal(ph.moderationReason, undefined);
    assert.ok(!JSON.stringify(detail).includes('Isi rahasia'));
    assert.ok(!JSON.stringify(detail).includes('Alasan internal'));
    assert.ok(!JSON.stringify(detail).includes('Balasan tersembunyi'));
    const biasa = detail.comments.find((c) => c.id === ok.id)!;
    assert.equal(biasa.isHidden, false);
    assert.equal(biasa.content, 'Komentar biasa');
    assert.equal(biasa.replies[0].isHidden, true);
    assert.equal(biasa.replies[0].content, undefined);
    assert.ok(!detail.comments.some((c) => c.id === pending.id));
  });
});

describe('feed: akses lintas komunitas ditolak', () => {
  it('orang_luar_tidak_bisa_membaca_membuat_atau_menyukai', async () => {
    const a = await scene();
    const b = await scene();
    const p = await feed.createPost(a.pengurus, { komunitasId: a.k.id, content: 'Internal A', postType: 'PENGUMUMAN' });
    await assert.rejects(feed.getPost(p.id, b.anggota), ForbiddenException);
    await assert.rejects(feed.listPosts(b.anggota, { komunitasId: a.k.id }), ForbiddenException);
    await assert.rejects(feed.createPost(b.pengurus, { komunitasId: a.k.id, content: 'x' }), ForbiddenException);
    await assert.rejects(feed.likePost(p.id, b.anggota), ForbiddenException);
    const tanpaFilter = (await feed.listPosts(b.anggota, {})).items as Item[];
    assert.ok(!tanpaFilter.some((i) => i.id === p.id));
  });
});
