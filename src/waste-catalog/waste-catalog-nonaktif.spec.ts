/**
 * R-5: jenis katalog NONAKTIF (status ARCHIVED). Staf komunitas (Pengurus/Petugas) dan Admin boleh membaca detail/daftar jenis nonaktif
 * milik komunitasnya dan mengaktifkannya kembali (PATCH status); anggota biasa tetap hanya melihat yang aktif.
 * Berjalan di rumahpilah_test. Jalankan: pnpm test:katalog-nonaktif (lewat pembungkus).
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';
import { WasteCatalogService } from './waste-catalog.service';

let prisma: PrismaService;
let catalog: WasteCatalogService;
let k: { id: string };
let kLain: { id: string };
const roles = {} as Record<'PENGURUS' | 'PETUGAS' | 'ANGGOTA', ReturnType<typeof authUser>>;
let adminAuth: ReturnType<typeof authUser>;

before(async () => {
  prisma = await createTestPrisma();
  catalog = new WasteCatalogService(prisma);
  k = await makeKomunitas(prisma);
  kLain = await makeKomunitas(prisma);
  for (const role of ['PENGURUS', 'PETUGAS', 'ANGGOTA'] as const) {
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, k.id, role);
    roles[role] = authUser(u.id, [{ membershipId: m.id, komunitasId: k.id, role }]);
  }
  const a = await makeUser(prisma);
  adminAuth = authUser(a.id, [], 'SUPER_ADMIN');
});
after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function nonaktif(price: number | null = 1000, komunitasId = k.id) {
  const item = await makeCatalogItem(prisma, { komunitasId, currentPrice: price });
  await prisma.wasteCatalogItem.update({ where: { id: item.id }, data: { status: 'ARCHIVED', manuallyDisabledAt: new Date() } });
  return item;
}

describe('R-5: jenis katalog nonaktif', () => {
  it('detail: Pengurus, Petugas, dan Admin boleh membaca item ARCHIVED; anggota biasa 404', async () => {
    const item = await nonaktif();
    for (const who of [roles.PENGURUS, roles.PETUGAS, adminAuth]) {
      const d = await catalog.detail(item.id, who);
      assert.equal(d.id, item.id);
      assert.equal(d.status, 'ARCHIVED');
    }
    await assert.rejects(catalog.detail(item.id, roles.ANGGOTA), NotFoundException);
    await assert.rejects(catalog.priceHistory(item.id, roles.ANGGOTA), NotFoundException);
    await assert.rejects(catalog.priceTimeline(item.id, roles.ANGGOTA), NotFoundException);
    assert.ok((await catalog.priceHistory(item.id, roles.PETUGAS)).items);
  });

  it('list ?status=ARCHIVED: staf melihat item nonaktif komunitasnya; anggota 403; default tetap menyembunyikan', async () => {
    const item = await nonaktif();
    const aktif = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 500 });
    for (const who of [roles.PENGURUS, roles.PETUGAS, adminAuth]) {
      const res = await catalog.list({ komunitasId: k.id, status: 'ARCHIVED', pageSize: 200 }, who);
      assert.ok(res.items.some((i) => i.id === item.id));
      assert.ok(!res.items.some((i) => i.id === aktif.id));
    }
    await assert.rejects(catalog.list({ komunitasId: k.id, status: 'ARCHIVED' }, roles.ANGGOTA), ForbiddenException);
    const def = await catalog.list({ komunitasId: k.id, pageSize: 200 }, roles.PENGURUS);
    assert.ok(!def.items.some((i) => i.id === item.id));
    assert.ok(def.items.some((i) => i.id === aktif.id));
  });

  it('staf komunitas lain tidak melihat item nonaktif (404 detail, 404 daftar)', async () => {
    const item = await nonaktif();
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, kLain.id, 'PENGURUS');
    const luar = authUser(u.id, [{ membershipId: m.id, komunitasId: kLain.id, role: 'PENGURUS' }]);
    await assert.rejects(catalog.detail(item.id, luar), NotFoundException);
    await assert.rejects(catalog.list({ komunitasId: k.id, status: 'ARCHIVED' }, luar), NotFoundException);
  });

  it('aktifkan kembali: ARCHIVED -> ACTIVE bila berharga, PENDING bila tanpa harga; audit + manuallyDisabledAt dibersihkan', async () => {
    const berharga = await nonaktif(1000);
    const row = await catalog.update(berharga.id, { status: 'ACTIVE' } as never, roles.PENGURUS);
    assert.equal(row.status, 'ACTIVE');
    assert.equal(row.manuallyDisabledAt, null);
    const log = await prisma.auditLog.findFirstOrThrow({ where: { entityId: berharga.id, action: 'CATALOG_ITEM_UPDATED' } });
    assert.deepEqual((log.diff as { status?: unknown }).status, { from: 'ARCHIVED', to: 'ACTIVE' });
    assert.equal(log.actorId, roles.PENGURUS.id);
    // Muncul lagi di daftar default.
    assert.ok((await catalog.list({ komunitasId: k.id, pageSize: 200 }, roles.ANGGOTA)).items.some((i) => i.id === berharga.id));

    const tanpaHarga = await nonaktif(null);
    assert.equal((await catalog.update(tanpaHarga.id, { status: 'ACTIVE' } as never, roles.PENGURUS)).status, 'PENDING');
  });

  it('aktifkan kembali: Petugas dan anggota ditolak; Admin global wajib alasan', async () => {
    const item = await nonaktif();
    await assert.rejects(catalog.update(item.id, { status: 'ACTIVE' } as never, roles.PETUGAS), ForbiddenException);
    await assert.rejects(catalog.update(item.id, { status: 'ACTIVE' } as never, roles.ANGGOTA), ForbiddenException);
    await assert.rejects(catalog.update(item.id, { status: 'ACTIVE' } as never, adminAuth), /Alasan/);
    const row = await catalog.update(item.id, { status: 'ACTIVE', reason: 'Dikumpulkan lagi' } as never, adminAuth);
    assert.equal(row.status, 'ACTIVE');
  });

  it('aktifkan kembali kategori fasilitas yang sudah mati ditolak untuk Pengurus', async () => {
    await prisma.komunitas.update({ where: { id: kLain.id }, data: { facilities: ['PLASTIK'] } });
    const item = await makeCatalogItem(prisma, { komunitasId: kLain.id, currentPrice: 1000 });
    await prisma.wasteCatalogItem.update({
      where: { id: item.id },
      data: { category: 'KACA', status: 'ARCHIVED', manuallyDisabledAt: new Date() }
    });
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, kLain.id, 'PENGURUS');
    const p = authUser(u.id, [{ membershipId: m.id, komunitasId: kLain.id, role: 'PENGURUS' }]);
    await assert.rejects(catalog.update(item.id, { status: 'ACTIVE' } as never, p), /fasilitas/);
  });
});
