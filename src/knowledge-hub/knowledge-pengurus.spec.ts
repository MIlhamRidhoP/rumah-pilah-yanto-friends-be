/**
 * F3 (PDF Ilham 7, 7.1, 7.3 kanan): Pengurus menulis, menayangkan, mengarsipkan, dan menghapus permanen
 * konten Pengetahuan komunitasnya sendiri, serta melihat daftar kode jenis tanpa panduan.
 * Berjalan di rumahpilah_test (DATABASE_URL eksplisit).
 */
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { MediaService } from '../media/media.service';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { KnowledgeHubService } from './knowledge-hub.service';

let prisma: PrismaService;
let service: KnowledgeHubService;
const articleIds: string[] = [];
const itemIds: string[] = [];

describe('F3 (7, 7.1, 7.3): Pengetahuan oleh Pengurus komunitas', () => {
  let k1Id: string;
  let k2Id: string;
  let pengurus1a: AuthUser;
  let pengurus1b: AuthUser;
  let petugas1: AuthUser;
  let anggota1: AuthUser;
  let pengurus2: AuthUser;
  let adminUser: AuthUser;

  before(async () => {
    prisma = await createTestPrisma();
    const media = new MediaService({ save: async () => ({ url: '', key: '' }) }, fakeConfig({ APP_PUBLIC_URL: 'http://localhost:3333' }));
    service = new KnowledgeHubService(prisma, media, new WasteCatalogService(prisma));

    const k1 = await makeKomunitas(prisma);
    const k2 = await makeKomunitas(prisma);
    k1Id = k1.id;
    k2Id = k2.id;

    const uP1a = await makeUser(prisma);
    const uP1b = await makeUser(prisma);
    const uPet1 = await makeUser(prisma);
    const uAng1 = await makeUser(prisma);
    const uP2 = await makeUser(prisma);
    const uAdmin = await makeUser(prisma);

    const mP1a = await makeMembership(prisma, uP1a.id, k1Id, 'PENGURUS');
    const mP1b = await makeMembership(prisma, uP1b.id, k1Id, 'PENGURUS');
    const mPet1 = await makeMembership(prisma, uPet1.id, k1Id, 'PETUGAS');
    const mAng1 = await makeMembership(prisma, uAng1.id, k1Id, 'ANGGOTA');
    const mP2 = await makeMembership(prisma, uP2.id, k2Id, 'PENGURUS');

    pengurus1a = authUser(uP1a.id, [{ membershipId: mP1a.id, komunitasId: k1Id, role: 'PENGURUS' }]);
    pengurus1b = authUser(uP1b.id, [{ membershipId: mP1b.id, komunitasId: k1Id, role: 'PENGURUS' }]);
    petugas1 = authUser(uPet1.id, [{ membershipId: mPet1.id, komunitasId: k1Id, role: 'PETUGAS' }]);
    anggota1 = authUser(uAng1.id, [{ membershipId: mAng1.id, komunitasId: k1Id, role: 'ANGGOTA' }]);
    pengurus2 = authUser(uP2.id, [{ membershipId: mP2.id, komunitasId: k2Id, role: 'PENGURUS' }]);
    adminUser = authUser(uAdmin.id, [], 'SUPER_ADMIN');
  });

  after(async () => {
    if (articleIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { entityType: 'KnowledgeArticle', entityId: { in: articleIds } } });
      await prisma.knowledgeArticle.deleteMany({ where: { id: { in: articleIds } } });
    }
    if (itemIds.length > 0) {
      await prisma.wasteCatalogItem.deleteMany({ where: { id: { in: itemIds } } });
    }
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('pengurus_tulis_draft_tersembunyi_dari_pengurus_lain_tayang_langsung_dan_hapus_permanen_dari_arsip', async () => {
    const tag = `f3-${randomUUID().slice(0, 6)}`;
    const skuK1 = `F3-${randomUUID().slice(0, 5).toUpperCase()}`;
    const catItem = await prisma.wasteCatalogItem.create({
      data: { komunitasId: k1Id, sku: skuK1, name: 'Plastik Khusus K1', category: 'PLASTIK', uom: 'KG', currentPrice: 3000 }
    });
    itemIds.push(catItem.id);

    // Buat draft sebagai pengurus1a (komunitasId otomatis terikat ke k1Id)
    const draft = await service.create(
      {
        title: `Panduan ${tag}`,
        kind: 'PANDUAN',
        visibility: 'KHUSUS_ANGGOTA',
        status: 'DRAFT',
        tags: [tag],
        wasteCodes: [skuK1],
        content: { v: 1, blocks: [{ type: 'paragraph', text: 'Bilas dan keringkan sebelum disetor.' }] }
      },
      pengurus1a
    );
    articleIds.push(draft.id);
    assert.equal(draft.komunitasId, k1Id);
    assert.equal(draft.status, 'DRAFT');

    const rowDraft = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: draft.id } });
    assert.equal(rowDraft.authorId, pengurus1a.id);
    assert.equal(rowDraft.publishedById, null);

    // Visibilitas draft: terlihat penulis & admin, TIDAK terlihat pengurus lain di komunitas sama maupun anggota
    const listAuthor = await service.list({ tag, includeUnpublished: true }, pengurus1a);
    assert.deepEqual(
      listAuthor.items.map((i) => i.slug),
      [draft.slug]
    );
    const listAdmin = await service.list({ tag, includeUnpublished: true }, adminUser);
    assert.ok(listAdmin.items.some((i) => i.slug === draft.slug));
    const listOtherPengurus = await service.list({ tag, includeUnpublished: true }, pengurus1b);
    assert.equal(listOtherPengurus.items.length, 0, 'draft tidak boleh terlihat pengurus lain');
    await assert.rejects(() => service.findBySlug(draft.slug, pengurus1b), NotFoundException);
    await assert.rejects(() => service.findBySlug(draft.slug, anggota1), NotFoundException);

    // Tayang langsung tanpa persetujuan admin -> mencatat publishedAt & publishedById
    const live = await service.setStatus(draft.id, { status: 'TAYANG' }, pengurus1a);
    assert.equal(live.status, 'TAYANG');
    assert.ok(live.publishedAt);
    const rowLive = await prisma.knowledgeArticle.findUniqueOrThrow({ where: { id: draft.id } });
    assert.equal(rowLive.publishedById, pengurus1a.id);

    // Anggota komunitas langsung dapat membacanya
    const readByAnggota = await service.findBySlug(draft.slug, anggota1);
    assert.equal(readByAnggota.slug, draft.slug);

    // Hapus permanen saat masih TAYANG ditolak 400
    await assert.rejects(() => service.remove(draft.id, pengurus1a), BadRequestException);

    // Arsipkan lalu hapus permanen -> tercatat di AuditLog
    await service.setStatus(draft.id, { status: 'ARSIP' }, pengurus1a);
    const deleted = await service.remove(draft.id, pengurus1a);
    assert.equal(deleted.deleted, true);
    assert.equal(await prisma.knowledgeArticle.findUnique({ where: { id: draft.id } }), null);

    const audit = await prisma.auditLog.findFirst({
      where: { action: 'KNOWLEDGE_ARTICLE_DELETED', entityType: 'KnowledgeArticle', entityId: draft.id }
    });
    assert.ok(audit, 'AuditLog KNOWLEDGE_ARTICLE_DELETED wajib tercatat');
    assert.equal(audit.actorId, pengurus1a.id);
  });

  it('pengurus_ditolak_403_untuk_konten_admin_komunitas_lain_faq_atau_non_pengurus', async () => {
    const adminArticle = await service.create(
      { title: `Pusat ${randomUUID().slice(0, 6)}`, kind: 'ARTIKEL', status: 'ARSIP', body: 'Isi pusat' },
      adminUser
    );
    articleIds.push(adminArticle.id);

    const k2Article = await service.create(
      { title: `Milik K2 ${randomUUID().slice(0, 6)}`, kind: 'SOP', status: 'ARSIP', body: 'Isi K2' },
      pengurus2
    );
    articleIds.push(k2Article.id);

    // Pengurus K1 mencoba ubah/status/hapus konten admin atau konten K2 -> 403
    for (const target of [adminArticle.id, k2Article.id]) {
      await assert.rejects(() => service.update(target, { title: 'Dibajak' }, pengurus1a), ForbiddenException);
      await assert.rejects(() => service.setStatus(target, { status: 'TAYANG' }, pengurus1a), ForbiddenException);
      await assert.rejects(() => service.remove(target, pengurus1a), ForbiddenException);
    }

    // Pengurus K1 mencoba buat FAQ -> 403
    await assert.rejects(() => service.create({ title: 'FAQ Pengurus', kind: 'FAQ', body: 'isi' }, pengurus1a), ForbiddenException);
    // Pengurus K1 mencoba buat konten untuk K2 -> 403
    await assert.rejects(
      () => service.create({ title: 'Lintas Komunitas', kind: 'ARTIKEL', komunitasId: k2Id, body: 'isi' }, pengurus1a),
      ForbiddenException
    );
    // Petugas & Anggota mencoba buat konten -> 403
    await assert.rejects(() => service.create({ title: 'Oleh Petugas', kind: 'ARTIKEL', body: 'isi' }, petugas1), ForbiddenException);
    await assert.rejects(() => service.create({ title: 'Oleh Anggota', kind: 'ARTIKEL', body: 'isi' }, anggota1), ForbiddenException);
  });

  it('missingGuideCodes_mengembalikan_kode_aktif_komunitas_tanpa_panduan_tayang', async () => {
    const suf = randomUUID().slice(0, 4).toUpperCase();
    const [skuCoveredK1, skuMissing, skuCoveredPusat, skuArchived] = [`C1-${suf}`, `M1-${suf}`, `CP-${suf}`, `AR-${suf}`];

    const createdItems = await Promise.all([
      prisma.wasteCatalogItem.create({
        data: { komunitasId: k1Id, sku: skuCoveredK1, name: 'Terliput K1', category: 'PLASTIK', uom: 'KG', currentPrice: 1000 }
      }),
      prisma.wasteCatalogItem.create({
        data: { komunitasId: k1Id, sku: skuMissing, name: 'Belum Ada Panduan', category: 'KERTAS', uom: 'KG', currentPrice: 1000 }
      }),
      prisma.wasteCatalogItem.create({
        data: { komunitasId: k1Id, sku: skuCoveredPusat, name: 'Terliput Pusat', category: 'BESI', uom: 'KG', currentPrice: 1000 }
      }),
      prisma.wasteCatalogItem.create({
        data: {
          komunitasId: k1Id,
          sku: skuArchived,
          name: 'Diarsipkan',
          category: 'KACA',
          uom: 'KG',
          currentPrice: 1000,
          status: 'ARCHIVED'
        }
      }),
      prisma.wasteCatalogItem.create({
        data: { komunitasId: null, sku: skuCoveredPusat, name: 'Acuan Pusat', category: 'BESI', uom: 'KG', currentPrice: 1000 }
      })
    ]);
    itemIds.push(...createdItems.map((i) => i.id));

    const a1 = await service.create(
      { title: `Panduan ${skuCoveredK1}`, kind: 'PANDUAN', status: 'TAYANG', wasteCodes: [skuCoveredK1], body: 'isi' },
      pengurus1a
    );
    const a2 = await service.create(
      { title: `Draft ${skuMissing}`, kind: 'PANDUAN', status: 'DRAFT', wasteCodes: [skuMissing], body: 'isi' },
      pengurus1a
    );
    const a3 = await service.create(
      { title: `Pusat ${skuCoveredPusat}`, kind: 'PANDUAN', status: 'TAYANG', wasteCodes: [skuCoveredPusat], body: 'isi' },
      adminUser
    );
    articleIds.push(a1.id, a2.id, a3.id);

    const res = await service.missingGuideCodes(k1Id, pengurus1a);
    const skus = res.items.map((i) => i.sku).filter((s) => s.endsWith(suf));
    assert.deepEqual(skus, [skuMissing]);

    // Pengurus K1 menanyakan komunitas lain -> 403
    await assert.rejects(() => service.missingGuideCodes(k2Id, pengurus1a), ForbiddenException);
    // Anggota menanyakan -> 403
    await assert.rejects(() => service.missingGuideCodes(k1Id, anggota1), ForbiddenException);
  });

  it('G1_operasi_tulis_tanpa_actor_ditolak_403_bukan_dianggap_admin', async () => {
    const existing = await service.create(
      { title: `G1 Uji ${randomUUID().slice(0, 6)}`, kind: 'ARTIKEL', status: 'ARSIP', body: 'isi g1' },
      adminUser
    );
    articleIds.push(existing.id);

    await assert.rejects(
      () => service.create({ title: 'Tanpa Actor', kind: 'ARTIKEL', body: 'isi' }, undefined as never),
      ForbiddenException
    );
    await assert.rejects(() => service.update(existing.id, { title: 'Ubah Tanpa Actor' }, undefined as never), ForbiddenException);
    await assert.rejects(() => service.setStatus(existing.id, { status: 'TAYANG' }, undefined as never), ForbiddenException);
    await assert.rejects(() => service.setPublished(existing.id, { isPublished: true }, undefined as never), ForbiddenException);
    await assert.rejects(() => service.remove(existing.id, undefined as never), ForbiddenException);
  });
});
