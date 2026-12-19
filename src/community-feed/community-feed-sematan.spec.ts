/**
 * PWA Anggota 1.0: sematan post feed. Hanya Pengurus komunitas post itu atau Admin (sewilayah) yang menyematkan; sematan tampil di atas
 * daftar (lintas halaman). Anggota/Petugas dan Pengurus komunitas lain ditolak. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:feed-sematan (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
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

async function person(komunitasId: string, role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS') {
  const user = await makeUser(prisma);
  userIds.push(user.id);
  await makeMembership(prisma, user.id, komunitasId, role);
  return actor(user.id);
}

async function admin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const user = await makeUser(prisma);
  userIds.push(user.id);
  await prisma.globalRoleAssignment.create({ data: { userId: user.id, role, ...(regionScope ? { regionScope } : {}) } });
  return actor(user.id);
}

async function scene() {
  const k = await makeKomunitas(prisma);
  komunitasIds.push(k.id);
  const anggota = await person(k.id, 'ANGGOTA');
  const pengurus = await person(k.id, 'PENGURUS');
  return { k, anggota, pengurus };
}

const post = (komunitasId: string, authorId: string, content: string, createdAt: Date) =>
  // M13 (audit 17 Des): hanya Pengumuman yang bisa disematkan.
  prisma.communityPost.create({ data: { komunitasId, authorId, content, createdAt, postType: 'PENGUMUMAN' } });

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

const ids = async (user: AuthUser, komunitasId: string, page = 1, pageSize = 20) =>
  (await feed.listPosts(user, { komunitasId, page, pageSize })).items.map((p) => (p as { id: string }).id);

describe('sematan post feed', () => {
  it('pengurus_menyematkan_sematan_di_atas_walau_post_lama_dan_lepas_sematan_mengembalikan_urutan', async () => {
    const s = await scene();
    const t = Date.now();
    const lama = await post(s.k.id, s.anggota.id, 'Post lama', new Date(t - 3 * 86_400_000));
    const tengah = await post(s.k.id, s.anggota.id, 'Post tengah', new Date(t - 2 * 86_400_000));
    const baru = await post(s.k.id, s.anggota.id, 'Post baru', new Date(t - 1 * 86_400_000));

    assert.deepEqual(await ids(s.anggota, s.k.id), [baru.id, tengah.id, lama.id]);

    const r = await feed.pinPost(lama.id, s.pengurus);
    assert.equal(r.isPinned, true);
    assert.ok(r.pinnedAt);
    assert.deepEqual(await ids(s.anggota, s.k.id), [lama.id, baru.id, tengah.id]);

    const items = (await feed.listPosts(s.anggota, { komunitasId: s.k.id })).items as { id: string; isPinned: boolean }[];
    assert.deepEqual(
      items.map((i) => i.isPinned),
      [true, false, false]
    );
    assert.equal(((await feed.getPost(lama.id, s.anggota)) as { isPinned: boolean }).isPinned, true);

    // Pengurus tahap 6: maksimal satu sematan per komunitas; menyematkan yang baru melepas yang lama (disebut di respons).
    const ganti = await feed.pinPost(tengah.id, s.pengurus);
    assert.deepEqual(ganti.unpinnedPostIds, [lama.id]);
    assert.deepEqual(await ids(s.anggota, s.k.id), [tengah.id, baru.id, lama.id]);
    assert.equal((await prisma.communityPost.findUniqueOrThrow({ where: { id: lama.id } })).pinnedAt, null);

    // Berlaku lintas halaman (halaman 1 ukuran 1 memuat sematan teratas).
    assert.deepEqual(await ids(s.anggota, s.k.id, 1, 1), [tengah.id]);
    assert.deepEqual(await ids(s.anggota, s.k.id, 2, 1), [baru.id]);

    // Idempoten + lepas sematan.
    assert.equal((await feed.pinPost(tengah.id, s.pengurus)).isPinned, true);
    assert.equal((await feed.unpinPost(tengah.id, s.pengurus)).isPinned, false);
    await feed.unpinPost(lama.id, s.pengurus);
    assert.deepEqual(await ids(s.anggota, s.k.id), [baru.id, tengah.id, lama.id]);
    assert.equal((await prisma.communityPost.findUniqueOrThrow({ where: { id: lama.id } })).pinnedById, null);
  });

  it('anggota_petugas_dan_pengurus_komunitas_lain_ditolak_tanpa_efek', async () => {
    const s = await scene();
    const lain = await scene();
    const petugas = await person(s.k.id, 'PETUGAS');
    const p = await post(s.k.id, s.anggota.id, 'Kabar', new Date());

    for (const penyerang of [s.anggota, petugas, lain.pengurus, lain.anggota]) {
      await assert.rejects(feed.pinPost(p.id, penyerang), ForbiddenException);
    }
    assert.equal((await prisma.communityPost.findUniqueOrThrow({ where: { id: p.id } })).pinnedAt, null);

    await feed.pinPost(p.id, s.pengurus);
    await assert.rejects(feed.unpinPost(p.id, lain.pengurus), ForbiddenException);
    assert.ok((await prisma.communityPost.findUniqueOrThrow({ where: { id: p.id } })).pinnedAt, 'sematan utuh');
  });

  it('admin_super_boleh_admin_wilayah_hanya_sewilayah_dan_post_tersembunyi_atau_tak_ada_404', async () => {
    const s = await scene(); // kecamatan fixture 'Uji'
    const p = await post(s.k.id, s.anggota.id, 'Kabar', new Date());
    const superA = await admin('SUPER_ADMIN');
    const sewilayah = await admin('REGIONAL_ADMIN', 'Uji');
    const luar = await admin('REGIONAL_ADMIN', 'Wilayah Lain');
    const tanpa = await admin('REGIONAL_ADMIN');

    await assert.rejects(feed.pinPost(p.id, luar), ForbiddenException);
    await assert.rejects(feed.pinPost(p.id, tanpa), ForbiddenException);
    assert.equal((await feed.pinPost(p.id, sewilayah)).isPinned, true);
    assert.equal((await feed.unpinPost(p.id, superA)).isPinned, false);

    const hilang = await prisma.communityPost.create({
      data: { komunitasId: s.k.id, authorId: s.anggota.id, content: 'x', status: 'REMOVED' }
    });
    await assert.rejects(feed.pinPost(hilang.id, s.pengurus), NotFoundException);
    await assert.rejects(feed.pinPost('tidak-ada', s.pengurus), NotFoundException);
  });

  it('sematan_dan_lepas_tercatat_di_jejak_audit_komunitas', async () => {
    const s = await scene();
    const p = await post(s.k.id, s.anggota.id, 'Kabar', new Date());
    await feed.pinPost(p.id, s.pengurus);
    await feed.unpinPost(p.id, s.pengurus);
    const log = await prisma.auditLog.findMany({ where: { entityId: p.id }, orderBy: { createdAt: 'asc' } });
    assert.deepEqual(
      log.map((l) => l.action),
      ['POST_PINNED', 'POST_UNPINNED']
    );
    assert.ok(log.every((l) => l.komunitasId === s.k.id && l.actorId === s.pengurus.id));
  });
});
