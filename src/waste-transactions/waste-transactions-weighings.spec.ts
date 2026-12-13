/**
 * F5 (PDF Ilham 6.1): Beberapa kali timbang per jenis, dijumlah otomatis dan disimpan di metadata.lineWeighings (tanpa migrasi).
 * Berjalan di rumahpilah_test (DATABASE_URL eksplisit).
 */
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';

let prisma: PrismaService;
let wasteService: ReturnType<typeof buildWasteService>['service'];
const itemIds: string[] = [];

describe('F5 (6.1): Validasi dan penyimpanan rincian timbangan berulang per baris', () => {
  let komunitasId: string;
  let anggotaMembershipId: string;
  let petugasUser: ReturnType<typeof authUser>;
  let kgItemId: string;
  let pcsItemId: string;

  before(async () => {
    prisma = await createTestPrisma();
    wasteService = buildWasteService(prisma, { ledgerWrite: false }).service;

    const k = await makeKomunitas(prisma);
    komunitasId = k.id;
    const uPetugas = await makeUser(prisma);
    const uAnggota = await makeUser(prisma);
    const mPetugas = await makeMembership(prisma, uPetugas.id, komunitasId, 'PETUGAS');
    const mAnggota = await makeMembership(prisma, uAnggota.id, komunitasId, 'ANGGOTA');
    anggotaMembershipId = mAnggota.id;
    petugasUser = authUser(uPetugas.id, [{ membershipId: mPetugas.id, komunitasId, role: 'PETUGAS' }]);

    const kgItem = await prisma.wasteCatalogItem.create({
      data: {
        komunitasId,
        sku: `WKG-${randomUUID().slice(0, 4)}`,
        name: 'Kardus Timbang',
        category: 'KERTAS',
        uom: 'KG',
        currentPrice: 2000
      }
    });
    const pcsItem = await prisma.wasteCatalogItem.create({
      data: {
        komunitasId,
        sku: `WPC-${randomUUID().slice(0, 4)}`,
        name: 'Galon Timbang',
        category: 'PLASTIK',
        uom: 'PCS',
        currentPrice: 3000
      }
    });
    kgItemId = kgItem.id;
    pcsItemId = pcsItem.id;
    itemIds.push(kgItemId, pcsItemId);
  });

  after(async () => {
    const txs = await prisma.wasteTransaction.findMany({ where: { komunitasId }, select: { id: true } });
    const ids = txs.map((t) => t.id);
    if (ids.length > 0) {
      await prisma.pointsLedgerEntry.deleteMany({ where: { transactionId: { in: ids } } });
      await prisma.auditLog.deleteMany({ where: { entityId: { in: ids } } });
      await prisma.wasteTransaction.deleteMany({ where: { id: { in: ids } } });
    }
    if (itemIds.length > 0) {
      await prisma.wasteCatalogItem.deleteMany({ where: { id: { in: itemIds } } });
    }
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('menerima_rincian_timbangan_valid_untuk_KG_dan_PCS_dan_menyimpan_di_metadata_lineWeighings', async () => {
    const created = await wasteService.create(
      {
        komunitasId,
        anggotaMembershipId,
        totalWeightKg: 2,
        lines: [
          {
            catalogItemId: kgItemId,
            material: 'Kardus Timbang',
            wasteType: 'KERTAS',
            qty: 2,
            uom: 'KG',
            unitPrice: 2000,
            weighings: [1.2, 0.8]
          },
          {
            catalogItemId: pcsItemId,
            material: 'Galon Timbang',
            wasteType: 'PLASTIK',
            qty: 5,
            uom: 'PCS',
            unitPrice: 3000,
            weighings: [2, 3]
          }
        ]
      },
      petugasUser
    );

    const saved = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: created.id } });
    const meta = (saved.metadata ?? {}) as {
      lineWeighings?: Array<{ catalogItemId: string | null; material: string; uom: string; weighings: number[] }>;
    };
    assert.ok(Array.isArray(meta.lineWeighings), 'metadata.lineWeighings harus tersimpan');
    assert.equal(meta.lineWeighings.length, 2);
    assert.deepEqual(meta.lineWeighings[0].weighings, [1.2, 0.8]);
    assert.equal(meta.lineWeighings[0].catalogItemId, kgItemId);
    assert.deepEqual(meta.lineWeighings[1].weighings, [2, 3]);
    assert.equal(meta.lineWeighings[1].catalogItemId, pcsItemId);
  });

  it('menolak_400_bila_jumlah_timbangan_tidak_sama_dengan_qty_atau_presisi_tidak_sah', async () => {
    const send = (line: {
      catalogItemId: string;
      material: string;
      wasteType: 'KERTAS' | 'PLASTIK';
      qty: number;
      uom: 'KG' | 'PCS';
      unitPrice: number;
      weighings: number[];
    }) =>
      wasteService.create(
        {
          komunitasId,
          anggotaMembershipId,
          totalWeightKg: 2,
          lines: [line]
        },
        petugasUser
      );

    // Jumlah tidak cocok dengan qty (1.2 + 0.8 = 2.0 != 2.5)
    await assert.rejects(
      () =>
        send({
          catalogItemId: kgItemId,
          material: 'Kardus Timbang',
          wasteType: 'KERTAS',
          qty: 2.5,
          uom: 'KG',
          unitPrice: 2000,
          weighings: [1.2, 0.8]
        }),
      BadRequestException
    );

    // KG lebih dari 2 angka desimal (tidak dibulatkan diam-diam)
    await assert.rejects(
      () =>
        send({
          catalogItemId: kgItemId,
          material: 'Kardus Timbang',
          wasteType: 'KERTAS',
          qty: 1.235,
          uom: 'KG',
          unitPrice: 2000,
          weighings: [1.235]
        }),
      BadRequestException
    );

    // Nilai <= 0
    await assert.rejects(
      () =>
        send({
          catalogItemId: kgItemId,
          material: 'Kardus Timbang',
          wasteType: 'KERTAS',
          qty: 1,
          uom: 'KG',
          unitPrice: 2000,
          weighings: [1, 0]
        }),
      BadRequestException
    );

    // PCS bukan bilangan bulat
    await assert.rejects(
      () =>
        send({
          catalogItemId: pcsItemId,
          material: 'Galon Timbang',
          wasteType: 'PLASTIK',
          qty: 2.5,
          uom: 'PCS',
          unitPrice: 3000,
          weighings: [1.5, 1]
        }),
      BadRequestException
    );
  });
});
