/**
 * Keputusan tim No. 60 & 67: Besi dan Logam dua jenis terpisah, masing-masing dengan daftar barangnya sendiri.
 * Penggabungan sementara di UP02/No. 60 dibatalkan: fasilitas BESI hanya mencakup kategori BESI, dan fasilitas
 * LOGAM hanya mencakup kategori LOGAM.
 * Berjalan di rumahpilah_test. Jalankan: pnpm exec tsx --test src/waste-catalog/waste-catalog-facility-besi.spec.ts
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { WasteFacility } from '@green-community/database';
import { catalogCategoriesForFacilities } from '@green-community/types';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { WasteCatalogService } from './waste-catalog.service';

let prisma: PrismaService;
let service: WasteCatalogService;
const komunitasIds: string[] = [];
const referenceIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  service = new WasteCatalogService(prisma);
});
after(async () => {
  await prisma.wasteCatalogItem.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
  await prisma.wasteCatalogItem.deleteMany({ where: { id: { in: referenceIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function komunitas() {
  const k = await makeKomunitas(prisma);
  komunitasIds.push(k.id);
  return k;
}

async function item(komunitasId: string | null, category: 'LOGAM' | 'BESI' | 'PLASTIK', sku = `UJI-${randomUUID().slice(0, 8)}`) {
  const row = await prisma.wasteCatalogItem.create({
    data: { komunitasId, sku, name: `Item uji ${sku}`, category, uom: 'KG', currentPrice: 3200, status: 'ACTIVE' }
  });
  if (komunitasId === null) referenceIds.push(row.id);
  return row;
}

const statusOf = async (id: string) => (await prisma.wasteCatalogItem.findUniqueOrThrow({ where: { id } })).status;

describe('Keputusan No. 60 & 67: fasilitas Besi dan Logam terpisah', () => {
  it('pemetaan_besi_dan_logam_terpisah', () => {
    assert.deepEqual(catalogCategoriesForFacilities(['BESI']), ['BESI']);
    assert.deepEqual(catalogCategoriesForFacilities(['LOGAM']), ['LOGAM']);
    assert.deepEqual([...catalogCategoriesForFacilities(['BESI', 'LOGAM'])].sort(), ['BESI', 'LOGAM']);
  });

  it('fasilitas_besi_tanpa_logam_mengarsipkan_LOGAM_dan_menjaga_BESI_aktif', async () => {
    const k = await komunitas();
    const besi = await item(k.id, 'BESI');
    const logam = await item(k.id, 'LOGAM');
    await service.syncCatalogWithFacilities(k.id, [WasteFacility.BESI, WasteFacility.PLASTIK]);
    assert.equal(await statusOf(besi.id), 'ACTIVE');
    assert.equal(await statusOf(logam.id), 'ARCHIVED');
  });

  it('fasilitas_logam_menghidupkan_kembali_item_LOGAM_yang_terarsip', async () => {
    const k = await komunitas();
    const logam = await item(k.id, 'LOGAM');
    await service.syncCatalogWithFacilities(k.id, [WasteFacility.BESI]);
    assert.equal(await statusOf(logam.id), 'ARCHIVED');
    await service.syncCatalogWithFacilities(k.id, [WasteFacility.BESI, WasteFacility.LOGAM]);
    assert.equal(await statusOf(logam.id), 'ACTIVE');
  });

  it('fasilitas_besi_hanya_menyalin_item_acuan_BESI_bukan_LOGAM', async () => {
    const k = await komunitas();
    const refBesi = await item(null, 'BESI');
    const refLogam = await item(null, 'LOGAM');
    await service.syncCatalogWithFacilities(k.id, [WasteFacility.BESI]);
    const copiedBesi = await prisma.wasteCatalogItem.findMany({ where: { komunitasId: k.id, sku: refBesi.sku } });
    const copiedLogam = await prisma.wasteCatalogItem.findMany({ where: { komunitasId: k.id, sku: refLogam.sku } });
    assert.equal(copiedBesi.length, 1);
    assert.equal(copiedBesi[0].category, 'BESI');
    assert.equal(copiedLogam.length, 0);
  });
});

describe('E7: pengurus mengubah nama dan kategori item katalog komunitasnya', () => {
  async function actor(komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') {
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, komunitasId, role);
    return authUser(u.id, [{ membershipId: m.id, komunitasId, role }]);
  }

  it('pengurus_boleh_ubah_nama_dan_kategori_sesuai_fasilitas_tanpa_ubah_sku', async () => {
    const k = await komunitas();
    await prisma.komunitas.update({ where: { id: k.id }, data: { facilities: [WasteFacility.PLASTIK, WasteFacility.BESI] } });
    const pengurus = await actor(k.id, 'PENGURUS');
    const row = await item(k.id, 'PLASTIK', `E7-${randomUUID().slice(0, 6)}`);

    const updated = await service.update(row.id, { name: '  Besi Pilihan  ', category: 'BESI', sku: 'PALSU' } as never, pengurus);
    assert.equal(updated.name, 'Besi Pilihan');
    assert.equal(updated.category, 'BESI');
    assert.equal(updated.sku, row.sku, 'sku tidak boleh berubah lewat update');
  });

  it('pengurus_ditolak_bila_nama_kosong_atau_kategori_di_luar_fasilitas_aktif', async () => {
    const k = await komunitas();
    await prisma.komunitas.update({ where: { id: k.id }, data: { facilities: [WasteFacility.PLASTIK] } });
    const pengurus = await actor(k.id, 'PENGURUS');
    const row = await item(k.id, 'PLASTIK');

    await assert.rejects(service.update(row.id, { name: '   ' }, pengurus), BadRequestException);
    await assert.rejects(service.update(row.id, { category: 'LOGAM' }, pengurus), BadRequestException);
  });

  it('petugas_anggota_pengurus_komunitas_lain_dan_katalog_acuan_ditolak_403', async () => {
    const k1 = await komunitas();
    const k2 = await komunitas();
    const row = await item(k1.id, 'PLASTIK');
    const ref = await item(null, 'PLASTIK');

    const petugas1 = await actor(k1.id, 'PETUGAS');
    const anggota1 = await actor(k1.id, 'ANGGOTA');
    const pengurus1 = await actor(k1.id, 'PENGURUS');
    const pengurus2 = await actor(k2.id, 'PENGURUS');

    for (const who of [petugas1, anggota1, pengurus2]) {
      await assert.rejects(service.update(row.id, { name: 'Ubah ilegal' }, who), ForbiddenException);
    }
    await assert.rejects(service.update(ref.id, { name: 'Ubah acuan' }, pengurus1), ForbiddenException);
  });
});
