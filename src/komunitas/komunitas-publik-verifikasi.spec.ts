/**
 * PERBAIKAN-7 (UA02 + UX17/UX21, C07, D21 foto komunitas, C20 moderasi): komunitas yang belum APPROVED tidak tampil di Jelajah/Peringkat
 * dan tidak menerima permintaan bergabung; verifikasi komunitas tercatat di AuditLog dan alasan tolak wajib di BE; foto komunitas hanya
 * dari penyimpanan sendiri; post admin dengan komunitasId palsu = 400. Berjalan di rumahpilah_test.
 * Jalankan: pnpm exec tsx --test src/komunitas/komunitas-publik-verifikasi.spec.ts
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import { MediaService } from '../media/media.service';
import { ModerationService } from '../moderation/moderation.service';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { KomunitasController } from './komunitas.controller';
import { KomunitasService } from './komunitas.service';

let prisma: PrismaService;
let service: KomunitasService;
let leaderboard: LeaderboardService;
const komunitasIds: string[] = [];
const postIds: string[] = [];
const notifications = { notify: async () => undefined };

async function komunitas(status: 'PENDING' | 'REVIEW' | 'APPROVED' | 'REJECTED', extra: { suspendedAt?: Date } = {}) {
  const k = await makeKomunitas(prisma);
  komunitasIds.push(k.id);
  return prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: status, ...extra } });
}

// Butir 2: REGIONAL_ADMIN tanpa regionScope ditolak; tes ini memakai Admin Wilayah sungguhan di kecamatan fixture makeKomunitas ('Uji').
async function makeAdmin() {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role: 'REGIONAL_ADMIN', regionScope: 'Uji' } });
  return authUser(u.id, [], 'REGIONAL_ADMIN');
}

async function allBoardIds(user: ReturnType<typeof authUser>) {
  const ids: string[] = [];
  for (let page = 1; ; page += 1) {
    const res = await leaderboard.getKomunitasBoard(user, 100, page);
    ids.push(...res.items.map((i) => i.komunitasId));
    if (page * 100 >= res.total) return ids;
  }
}

async function allAnggotaBoardMemberships(user: ReturnType<typeof authUser>) {
  const ids: string[] = [];
  for (let page = 1; ; page += 1) {
    const res = await leaderboard.getAnggotaBoard(user, 'global', undefined, 100, page);
    ids.push(...res.items.map((i) => i.membershipId));
    if (page * 100 >= res.total) return ids;
  }
}

async function allListIds(query: { publicOnly?: boolean; verificationStatus?: 'PENDING' }) {
  const ids: string[] = [];
  for (let page = 1; ; page += 1) {
    const res = await service.list({ ...query, page, pageSize: 500 });
    ids.push(...res.items.map((i) => i.id));
    if (page * 500 >= res.total) return ids;
  }
}

before(async () => {
  prisma = await createTestPrisma();
  const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  service = new KomunitasService(prisma, auth, notifications as never, null as never);
  leaderboard = new LeaderboardService(prisma);
});
after(async () => {
  await prisma.communityPost.deleteMany({ where: { id: { in: postIds } } });
  await prisma.auditLog.deleteMany({ where: { entityType: 'Komunitas', entityId: { in: komunitasIds } } });
  await prisma.komunitasJoinRequest.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('UA02: hanya komunitas APPROVED yang tampil publik dan bisa dilamar', () => {
  it('jelajah_non_admin_hanya_memuat_komunitas_approved', async () => {
    const approved = await komunitas('APPROVED');
    const pending = await komunitas('PENDING');
    const rejected = await komunitas('REJECTED');
    const ids = await allListIds({ publicOnly: true });
    assert.ok(ids.includes(approved.id));
    assert.ok(!ids.includes(pending.id), 'PENDING tidak tampil di Jelajah');
    assert.ok(!ids.includes(rejected.id), 'REJECTED tidak tampil di Jelajah (UX21)');
  });

  it('admin_tetap_melihat_komunitas_pending', async () => {
    const pending = await komunitas('PENDING');
    assert.ok((await allListIds({})).includes(pending.id));
    assert.ok((await allListIds({ verificationStatus: 'PENDING' })).includes(pending.id));
  });

  it('controller_meneruskan_publicOnly_hanya_untuk_non_admin', async () => {
    const seen: unknown[] = [];
    const controller = new KomunitasController({ list: (q: unknown) => seen.push(q) } as never, null as never);
    const anggota = authUser('u-anggota', []);
    controller.list(anggota, { verificationStatus: 'PENDING' });
    controller.list(await makeAdmin(), { verificationStatus: 'PENDING' });
    assert.equal((seen[0] as { publicOnly: boolean }).publicOnly, true);
    assert.equal((seen[1] as { publicOnly: boolean }).publicOnly, false);
  });

  it('ajukan_bergabung_ke_komunitas_belum_disetujui_ditolak', async () => {
    const pending = await komunitas('PENDING');
    const u = await makeUser(prisma);
    await assert.rejects(service.requestJoin(pending.id, u.id), (e: unknown) => {
      assert.ok(e instanceof BadRequestException);
      assert.match(e.message, /belum terverifikasi/);
      return true;
    });
    assert.equal(await prisma.komunitasJoinRequest.count({ where: { komunitasId: pending.id } }), 0);
  });

  it('ajukan_bergabung_ke_komunitas_approved_tetap_bisa', async () => {
    const approved = await komunitas('APPROVED');
    const u = await makeUser(prisma);
    const req = await service.requestJoin(approved.id, u.id);
    assert.equal(req.status, 'PENDING');
  });

  it('peringkat_komunitas_menyaring_status_verifikasi', async () => {
    const approved = await komunitas('APPROVED');
    const pending = await komunitas('PENDING');
    const viewer = authUser('u-lihat', []);
    const ids = await allBoardIds(viewer);
    assert.ok(ids.includes(approved.id));
    assert.ok(!ids.includes(pending.id));
  });

  it('UX17_peringkat_anggota_menyaring_komunitas_pending_dan_suspend', async () => {
    const approved = await komunitas('APPROVED');
    const pending = await komunitas('PENDING');
    const suspended = await komunitas('APPROVED', { suspendedAt: new Date() });
    const [a, b, c] = [await makeUser(prisma), await makeUser(prisma), await makeUser(prisma)];
    const ma = await makeMembership(prisma, a.id, approved.id);
    const mb = await makeMembership(prisma, b.id, pending.id);
    const mc = await makeMembership(prisma, c.id, suspended.id);
    const ids = await allAnggotaBoardMemberships(authUser('u-lihat', [], 'SUPER_ADMIN'));
    assert.ok(ids.includes(ma.id));
    assert.ok(!ids.includes(mb.id), 'anggota komunitas PENDING tidak diperingkat');
    assert.ok(!ids.includes(mc.id), 'anggota komunitas disuspend tidak diperingkat');
  });
});

describe('C07: verifikasi komunitas', () => {
  it('tolak_tanpa_alasan_ditolak_di_BE', async () => {
    const admin = await makeAdmin();
    const k = await komunitas('PENDING');
    await assert.rejects(service.verify(k.id, { status: 'REJECTED' }, admin), BadRequestException);
    await assert.rejects(service.verify(k.id, { status: 'REJECTED', note: '   ' }, admin), BadRequestException);
    assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } })).verificationStatus, 'PENDING');
  });

  it('perubahan_status_tercatat_di_auditlog_dengan_dari_ke_dan_catatan', async () => {
    const admin = await makeAdmin();
    const k = await komunitas('PENDING');
    // Keputusan tim No. 77: APPROVED tidak boleh kembali ke REJECTED; uji jejak audit pada transisi sah PENDING -> REVIEW -> REJECTED.
    await service.verify(k.id, { status: 'REVIEW', note: 'Dokumen sedang dicek' }, admin);
    await service.verify(k.id, { status: 'REJECTED', note: 'Ternyata alamat fiktif' }, admin);
    const logs = await prisma.auditLog.findMany({
      where: { entityType: 'Komunitas', entityId: k.id, action: 'KOMUNITAS_VERIFICATION_CHANGED' },
      orderBy: { createdAt: 'asc' }
    });
    assert.equal(logs.length, 2);
    assert.equal(logs[0].actorId, admin.id);
    assert.ok(
      logs.every((l) => l.komunitasId === k.id),
      'AuditLog verifikasi memuat komunitasId'
    );
    assert.deepEqual(logs[0].diff, { from: 'PENDING', to: 'REVIEW', note: 'Dokumen sedang dicek', byAdmin: true });
    assert.deepEqual(logs[1].diff, { from: 'REVIEW', to: 'REJECTED', note: 'Ternyata alamat fiktif', byAdmin: true });
  });

  it('catatan_baru_tidak_menghapus_isi_documents_lain', async () => {
    const admin = await makeAdmin();
    const k = await komunitas('PENDING');
    await prisma.komunitas.update({ where: { id: k.id }, data: { documents: { akta: 'akta.pdf', note: 'lama' } } });
    await service.verify(k.id, { status: 'REVIEW', note: 'Sedang dicek' }, admin);
    const row = await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } });
    assert.deepEqual(row.documents, { akta: 'akta.pdf', note: 'Sedang dicek' });
  });
});

describe('D21: foto komunitas hanya dari penyimpanan sendiri', () => {
  const media = new MediaService(null as never, fakeConfig({ APP_PUBLIC_URL: 'http://api.uji.test' }));
  const base = 'http://api.uji.test/uploads';

  it('url_luar_ditolak_unggahan_sendiri_diterima', async () => {
    const k = await komunitas('APPROVED');
    const calls: unknown[] = [];
    const controller = new KomunitasController({ update: async (...args: unknown[]) => calls.push(args) } as never, media);
    const user = authUser('u', [{ membershipId: 'm', komunitasId: k.id, role: 'PENGURUS' }]);
    assert.throws(() => controller.update(k.id, { photoUrl: 'https://pelacak.luar.test/a.png' }, user), BadRequestException);
    assert.throws(() => controller.update(k.id, { photoUrl: `${base}/community/lain-id/1-ab-foto.png` }, user), BadRequestException);
    assert.equal(calls.length, 0);
    await controller.update(k.id, { photoUrl: `${base}/community/${k.id}/1-ab12-foto.png` }, user);
    await controller.update(k.id, { photoUrl: `${base}/community/1-ab12-foto.webp` }, user);
    await controller.update(k.id, { photoUrl: '' }, user);
    await controller.update(k.id, { name: 'Tanpa foto' }, user);
    assert.equal(calls.length, 4);
  });
});

describe('C20: post admin dengan komunitasId palsu', () => {
  it('komunitas_tidak_ada_400_bukan_500', async () => {
    const mod = new ModerationService(prisma);
    const author = await makeUser(prisma);
    await assert.rejects(mod.createPost(author.id, { komunitasId: 'komunitas-palsu', content: 'Halo' }), BadRequestException);
    const k = await komunitas('APPROVED');
    const post = await mod.createPost(author.id, { komunitasId: k.id, content: 'Halo' });
    postIds.push(post.id);
    const tanpa = await mod.createPost(author.id, { content: 'Umum' });
    postIds.push(tanpa.id);
    assert.equal(tanpa.komunitasId, null);
  });
});
