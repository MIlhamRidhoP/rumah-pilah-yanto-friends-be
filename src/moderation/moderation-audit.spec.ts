/**
 * PERBAIKAN-5 (C12, bagian BE): setiap perubahan isi/status post oleh moderator tercatat di AuditLog (nilai lama dan baru, pelaku),
 * alasan wajib saat post disembunyikan lewat edit, dan hapus post menyimpan pelaku serta alasan. Berjalan di rumahpilah_test.
 * Jalankan: pnpm exec tsx --test src/moderation/moderation-audit.spec.ts
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeUser } from '../savings/test-support';
import { DeletePostAdminDto } from './dto/delete-post-admin.dto';
import { ModerationController } from './moderation.controller';
import { ModerationService } from './moderation.service';

let prisma: PrismaService;
let service: ModerationService;
const postIds: string[] = [];
const queueIds: string[] = [];

async function makePost(content = 'Isi asli pengguna') {
  const author = await makeUser(prisma);
  const post = await prisma.communityPost.create({ data: { authorId: author.id, content, mediaUrls: ['https://contoh.test/a.jpg'] } });
  postIds.push(post.id);
  return post;
}

async function logsFor(postId: string) {
  return prisma.auditLog.findMany({ where: { entityType: 'CommunityPost', entityId: postId }, orderBy: { createdAt: 'asc' } });
}

before(async () => {
  prisma = await createTestPrisma();
  service = new ModerationService(prisma);
});
after(async () => {
  await prisma.auditLog.deleteMany({ where: { entityId: { in: [...postIds, ...queueIds] } } });
  await prisma.moderationQueueItem.deleteMany({ where: { id: { in: queueIds } } });
  await prisma.communityPost.deleteMany({ where: { id: { in: postIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('C12: jejak moderasi post', () => {
  it('ubah_isi_post_tercatat_dengan_nilai_lama_baru_dan_pelaku', async () => {
    const mod = await makeUser(prisma);
    const post = await makePost();
    await service.updatePost(post.id, { content: 'Isi diubah moderator', mediaUrls: [] }, mod.id);

    const logs = await logsFor(post.id);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].action, 'MODERATION_POST_UPDATE');
    assert.equal(logs[0].actorId, mod.id);
    const diff = logs[0].diff as Record<string, { from: unknown; to: unknown }>;
    assert.deepEqual(diff.content, { from: 'Isi asli pengguna', to: 'Isi diubah moderator' });
    assert.deepEqual(diff.mediaUrls, { from: ['https://contoh.test/a.jpg'], to: [] });
  });

  it('simpan_tanpa_perubahan_tidak_menulis_audit', async () => {
    const mod = await makeUser(prisma);
    const post = await makePost();
    await service.updatePost(post.id, { content: post.content, status: 'APPROVED', reason: '' }, mod.id);
    assert.equal((await logsFor(post.id)).length, 0);
  });

  it('sembunyikan_lewat_edit_tanpa_alasan_ditolak', async () => {
    const mod = await makeUser(prisma);
    const post = await makePost();
    await assert.rejects(service.updatePost(post.id, { status: 'REMOVED', reason: '   ' }, mod.id), BadRequestException);
    assert.equal((await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } })).status, 'APPROVED');
    assert.equal((await logsFor(post.id)).length, 0);
  });

  it('ubah_status_tercatat_dengan_alasan', async () => {
    const mod = await makeUser(prisma);
    const post = await makePost();
    await service.updatePost(post.id, { status: 'REMOVED', reason: 'Spam' }, mod.id);
    const row = await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } });
    assert.equal(row.moderationReason, 'Spam');
    const [log] = await logsFor(post.id);
    assert.equal(log.actorId, mod.id);
    const diff = log.diff as Record<string, unknown>;
    assert.deepEqual(diff.status, { from: 'APPROVED', to: 'REMOVED' });
    assert.equal(diff.reason, 'Spam');
    assert.ok(!('content' in diff), 'hanya kolom yang berubah');
  });

  it('hapus_post_mencatat_pelaku_alasan_dan_status_lama', async () => {
    const mod = await makeUser(prisma);
    const post = await makePost();
    await service.deletePost(post.id, mod.id, 'Konten tidak pantas');
    const row = await prisma.communityPost.findUniqueOrThrow({ where: { id: post.id } });
    assert.equal(row.status, 'REMOVED');
    assert.equal(row.moderatedById, mod.id);
    assert.equal(row.moderationReason, 'Konten tidak pantas');
    const [log] = await logsFor(post.id);
    assert.equal(log.action, 'MODERATION_POST_DELETE');
    assert.equal(log.actorId, mod.id);
    assert.deepEqual((log.diff as Record<string, unknown>).status, { from: 'APPROVED', to: 'REMOVED' });
    assert.equal((log.diff as Record<string, unknown>).reason, 'Konten tidak pantas');
  });

  it('hapus_post_tanpa_alasan_tetap_tercatat_karena_FE_belum_mengirim_alasan', async () => {
    const mod = await makeUser(prisma);
    const post = await makePost();
    await service.deletePost(post.id, mod.id);
    const [log] = await logsFor(post.id);
    assert.equal(log.actorId, mod.id);
    assert.equal((log.diff as Record<string, unknown>).reason, null);
  });

  it('controller_hapus_meneruskan_pelaku_dan_alasan', async () => {
    const calls: unknown[][] = [];
    const fake = { deletePost: async (...args: unknown[]) => calls.push(args) } as unknown as ModerationService;
    const controller = new ModerationController(fake);
    await controller.deletePost('p1', { reason: 'Spam' }, authUser('mod-1', [], 'REGIONAL_ADMIN'));
    assert.deepEqual(calls, [['p1', 'mod-1', 'Spam']]);
  });

  it('dto_hapus_membatasi_alasan_300_karakter', async () => {
    assert.equal((await validate(plainToInstance(DeletePostAdminDto, {}))).length, 0);
    assert.equal((await validate(plainToInstance(DeletePostAdminDto, { reason: 'x'.repeat(301) }))).length, 1);
  });

  it('hapus_lewat_antrean_laporan_tercatat_di_audit', async () => {
    const mod = await makeUser(prisma);
    const post = await makePost();
    const item = await prisma.moderationQueueItem.create({
      data: { targetType: 'POST', targetId: post.id, reportReason: 'Dilaporkan spam' }
    });
    queueIds.push(item.id);
    await service.review(item.id, mod.id, 'REMOVE');
    const [log] = await logsFor(post.id);
    assert.equal(log.action, 'MODERATION_QUEUE_REMOVE');
    assert.equal(log.actorId, mod.id);
    assert.deepEqual((log.diff as Record<string, unknown>).status, { from: 'APPROVED', to: 'REMOVED' });
    assert.equal((log.diff as Record<string, unknown>).reason, 'Dilaporkan spam');
  });
});
