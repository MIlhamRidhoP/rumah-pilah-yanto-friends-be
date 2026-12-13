/**
 * PERBAIKAN-2 (B24, B36, B39): feed komunitas hanya untuk anggota AKTIF komunitas post itu (admin global boleh membaca dan
 * melaporkan), post yang tidak APPROVED (mis. REMOVED oleh moderator) tidak terjangkau selain oleh admin, dan rating hanya oleh
 * anggota aktif komunitas itu. Diuji lewat controller (tipis) supaya tanda tangan publik sama sebelum dan sesudah perbaikan.
 * Aktor dibentuk dari database persis seperti JwtStrategy (hanya keanggotaan ACTIVE). Berjalan di rumahpilah_test.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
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

/** Sama dengan JwtStrategy.validate: peran global dan keanggotaan ACTIVE dibaca ulang dari database. */
async function actor(userId: string): Promise<AuthUser> {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    include: { globalRoles: true, memberships: { where: { status: 'ACTIVE' }, include: { komunitas: { select: { name: true } } } } }
  });
  return toAuthUser(user as never);
}

async function komunitas() {
  const k = await makeKomunitas(prisma);
  komunitasIds.push(k.id);
  return k;
}

async function person(komunitasId?: string, status: 'ACTIVE' | 'INACTIVE' = 'ACTIVE') {
  const user = await makeUser(prisma);
  userIds.push(user.id);
  if (komunitasId) {
    const m = await makeMembership(prisma, user.id, komunitasId, 'ANGGOTA');
    if (status === 'INACTIVE') await prisma.komunitasMembership.update({ where: { id: m.id }, data: { status: 'INACTIVE' } });
  }
  return user;
}

async function admin() {
  const user = await makeUser(prisma);
  userIds.push(user.id);
  await prisma.globalRoleAssignment.create({ data: { userId: user.id, role: 'SUPER_ADMIN' } });
  return user;
}

/** Komunitas X dengan satu anggota aktif yang sudah memposting dan berkomentar. */
async function scene() {
  const k = await komunitas();
  const member = await person(k.id);
  const post = await prisma.communityPost.create({ data: { komunitasId: k.id, authorId: member.id, content: 'Kabar komunitas X' } });
  const comment = await prisma.postComment.create({ data: { postId: post.id, authorId: member.id, content: 'Komentar awal' } });
  return { k, member, post, comment };
}

before(async () => {
  prisma = await createTestPrisma();
  feed = new CommunityFeedController(new CommunityFeedService(prisma));
});
after(async () => {
  await prisma.moderationQueueItem.deleteMany({ where: { reportedById: { in: userIds } } });
  await prisma.communityPost.deleteMany({ where: { OR: [{ komunitasId: { in: komunitasIds } }, { authorId: { in: userIds } }] } });
  await prisma.komunitasRating.deleteMany({ where: { OR: [{ komunitasId: { in: komunitasIds } }, { authorId: { in: userIds } }] } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('B24: feed hanya untuk anggota aktif komunitas post itu', () => {
  it('bukan_anggota_tidak_bisa_membaca_daftar_post_komunitas_lain', async () => {
    const { k } = await scene();
    const outsider = await actor((await person()).id);
    await assert.rejects(feed.listPosts(outsider, { komunitasId: k.id }), ForbiddenException);
  });

  it('daftar_tanpa_komunitasId_hanya_memuat_komunitas_tempat_aktor_aktif', async () => {
    const x = await scene();
    const y = await scene();
    const outsider = await actor((await person()).id);
    const memberY = await actor(y.member.id);

    const seenByOutsider = await feed.listPosts(outsider, {});
    assert.equal(
      seenByOutsider.items.some((p) => (p as { id: string }).id === x.post.id),
      false,
      'post komunitas X tidak terlihat oleh akun tanpa komunitas'
    );
    const seenByY = (await feed.listPosts(memberY, {})).items.map((p) => (p as { id: string }).id);
    assert.ok(seenByY.includes(y.post.id), 'post komunitas sendiri terlihat');
    assert.equal(seenByY.includes(x.post.id), false, 'post komunitas lain tidak terlihat');
  });

  it('bukan_anggota_tidak_bisa_membuka_detail_post', async () => {
    const { post } = await scene();
    const outsider = await actor((await person()).id);
    await assert.rejects(feed.getPost(post.id, outsider), ForbiddenException);
  });

  it('bukan_anggota_tidak_bisa_memposting_ke_komunitas_lain_dan_post_tanpa_komunitas_ditolak', async () => {
    const { k } = await scene();
    const outsider = await actor((await person()).id);
    await assert.rejects(feed.createPost(outsider, { komunitasId: k.id, content: 'Iklan nyasar' }), ForbiddenException);
    await assert.rejects(feed.createPost(outsider, { content: 'Post tanpa komunitas' }), BadRequestException);
    assert.equal(await prisma.communityPost.count({ where: { authorId: outsider.id } }), 0, 'tidak ada post yang tertulis');
  });

  it('bukan_anggota_tidak_bisa_berkomentar_menyukai_atau_melaporkan', async () => {
    const { post, comment } = await scene();
    const outsider = await actor((await person()).id);
    await assert.rejects(feed.addComment(post.id, outsider, { content: 'Komentar nyasar' }), ForbiddenException);
    await assert.rejects(feed.likePost(post.id, outsider), ForbiddenException);
    await assert.rejects(feed.likeComment(comment.id, outsider), ForbiddenException);
    await assert.rejects(feed.reportPost(post.id, outsider, { reason: 'laporan nyasar' }), ForbiddenException);

    assert.equal(await prisma.postComment.count({ where: { authorId: outsider.id } }), 0);
    assert.equal(await prisma.postLike.count({ where: { userId: outsider.id } }), 0);
    assert.equal(await prisma.commentLike.count({ where: { userId: outsider.id } }), 0);
    assert.equal(await prisma.moderationQueueItem.count({ where: { reportedById: outsider.id } }), 0);
    const fresh = await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } });
    assert.equal(fresh.likeCount, 0, 'jumlah suka tidak berubah');
  });

  it('anggota_yang_keanggotaannya_INACTIVE_ditolak', async () => {
    const { k, post } = await scene();
    const former = await actor((await person(k.id, 'INACTIVE')).id);
    await assert.rejects(feed.listPosts(former, { komunitasId: k.id }), ForbiddenException);
    await assert.rejects(feed.getPost(post.id, former), ForbiddenException);
    await assert.rejects(feed.createPost(former, { komunitasId: k.id, content: 'Masih bisa?' }), ForbiddenException);
    await assert.rejects(feed.addComment(post.id, former, { content: 'Masih bisa?' }), ForbiddenException);
  });

  it('penulis_yang_sudah_keluar_tidak_bisa_mengedit_tetapi_tetap_bisa_menghapus_miliknya', async () => {
    const { k, member, post, comment } = await scene();
    await prisma.komunitasMembership.updateMany({ where: { userId: member.id, komunitasId: k.id }, data: { status: 'INACTIVE' } });
    const former = await actor(member.id);
    await assert.rejects(feed.updatePost(post.id, former, { content: 'Diubah setelah keluar' }), ForbiddenException);
    await assert.rejects(feed.updateComment(comment.id, former, { content: 'Diubah setelah keluar' }), ForbiddenException);

    assert.deepEqual(await feed.deleteComment(comment.id, former), { id: comment.id, isDeleted: true });
    assert.deepEqual(await feed.deletePost(post.id, former), { removed: true });
  });

  it('anggota_aktif_bisa_membaca_memposting_berkomentar_menyukai_dan_melaporkan', async () => {
    const { k, post, comment } = await scene();
    const member = await actor((await person(k.id)).id);

    const list = await feed.listPosts(member, { komunitasId: k.id });
    assert.ok(list.items.some((p) => (p as { id: string }).id === post.id));
    const detail = await feed.getPost(post.id, member);
    assert.equal(detail.id, post.id);

    const created = await feed.createPost(member, { komunitasId: k.id, content: 'Post anggota' });
    assert.equal(created.komunitasId, k.id);
    await feed.addComment(post.id, member, { content: 'Komentar anggota', parentId: comment.id });
    assert.equal((await feed.likePost(post.id, member)).isLiked, true);
    assert.equal((await feed.likeComment(comment.id, member)).isLiked, true);
    await feed.reportPost(post.id, member, { reason: 'laporan anggota' });
  });

  it('pengurus_dan_petugas_juga_terhitung_anggota_aktif', async () => {
    const { k, post } = await scene();
    const user = await makeUser(prisma);
    userIds.push(user.id);
    await makeMembership(prisma, user.id, k.id, 'PETUGAS');
    const petugas = await actor(user.id);
    assert.equal((await feed.getPost(post.id, petugas)).id, post.id);
  });

  it('admin_global_bisa_membaca_dan_melaporkan_tetapi_tidak_memposting_tanpa_keanggotaan', async () => {
    const { k, post } = await scene();
    const adm = await actor((await admin()).id);
    const list = await feed.listPosts(adm, { komunitasId: k.id });
    assert.ok(list.items.some((p) => (p as { id: string }).id === post.id));
    assert.equal((await feed.getPost(post.id, adm)).id, post.id);
    await feed.reportPost(post.id, adm, { reason: 'ditinjau admin' });

    await assert.rejects(feed.createPost(adm, { komunitasId: k.id, content: 'Admin memposting' }), ForbiddenException);
    await assert.rejects(feed.addComment(post.id, adm, { content: 'Admin berkomentar' }), ForbiddenException);
  });
});

describe('B36: post yang tidak APPROVED tidak terjangkau selain oleh admin', () => {
  for (const status of ['REMOVED', 'PENDING'] as const) {
    it(`post_${status}_tidak_bisa_dibuka_diedit_dikomentari_disukai_oleh_penulis_maupun_anggota`, async () => {
      const { k, member, post, comment } = await scene();
      await prisma.communityPost.update({ where: { id: post.id }, data: { status } });
      const author = await actor(member.id);
      const other = await actor((await person(k.id)).id);

      for (const who of [author, other]) {
        await assert.rejects(feed.getPost(post.id, who), NotFoundException);
        await assert.rejects(feed.addComment(post.id, who, { content: 'Komentar di post terhapus' }), NotFoundException);
        await assert.rejects(feed.likePost(post.id, who), NotFoundException);
        await assert.rejects(feed.likeComment(comment.id, who), NotFoundException);
        await assert.rejects(feed.reportPost(post.id, who, { reason: 'laporan post terhapus' }), NotFoundException);
      }
      await assert.rejects(feed.updatePost(post.id, author, { content: 'Dihidupkan lagi' }), NotFoundException);
      await assert.rejects(feed.updateComment(comment.id, author, { content: 'Diubah' }), NotFoundException);

      const fresh = await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } });
      assert.equal(fresh.content, 'Kabar komunitas X', 'isi tidak berubah');
      assert.equal(fresh.status, status, 'status tidak berubah');
      assert.equal(await prisma.postComment.count({ where: { postId: post.id } }), 1, 'tidak ada komentar baru');
      assert.equal(fresh.likeCount, 0);
    });
  }

  it('admin_global_tetap_bisa_membuka_post_REMOVED', async () => {
    const { post } = await scene();
    await prisma.communityPost.update({ where: { id: post.id }, data: { status: 'REMOVED' } });
    const adm = await actor((await admin()).id);
    const detail = await feed.getPost(post.id, adm);
    assert.equal(detail.id, post.id);
    assert.equal(detail.status, 'REMOVED');
  });
});

describe('B39: rating hanya oleh anggota aktif komunitas itu', () => {
  it('bukan_anggota_dan_anggota_INACTIVE_tidak_bisa_memberi_rating', async () => {
    const k = await komunitas();
    const outsider = await actor((await person()).id);
    const former = await actor((await person(k.id, 'INACTIVE')).id);
    const adm = await actor((await admin()).id);
    for (const who of [outsider, former, adm]) {
      await assert.rejects(feed.createRating(who, { komunitasId: k.id, score: 1, comment: 'jelek' }), ForbiddenException);
    }
    assert.equal(await prisma.komunitasRating.count({ where: { komunitasId: k.id } }), 0);
  });

  it('anggota_aktif_bisa_memberi_rating_dan_yang_sudah_keluar_tidak_bisa_mengubahnya', async () => {
    const k = await komunitas();
    const user = await person(k.id);
    const rating = await feed.createRating(await actor(user.id), { komunitasId: k.id, score: 5, comment: 'mantap' });
    assert.equal(rating.score, 5);

    await prisma.komunitasMembership.updateMany({ where: { userId: user.id, komunitasId: k.id }, data: { status: 'INACTIVE' } });
    const former = await actor(user.id);
    await assert.rejects(feed.updateRating(rating.id, former, { komunitasId: k.id, score: 1 }), ForbiddenException);
    assert.equal((await prisma.komunitasRating.findUniqueOrThrow({ where: { id: rating.id } })).score, 5);
    assert.deepEqual(await feed.deleteRating(rating.id, former), { removed: true }, 'menghapus ulasan sendiri tetap boleh');
  });

  it('komunitas_tidak_dikenal_tetap_404', async () => {
    const outsider = await actor((await person()).id);
    await assert.rejects(feed.createRating(outsider, { komunitasId: 'tidak-ada', score: 3 }), NotFoundException);
  });
});
