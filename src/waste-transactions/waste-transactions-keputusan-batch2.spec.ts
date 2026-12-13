/**
 * Tes keputusan tim Batch 2 (area koreksi tanggal/setoran lama, anggota, bank sampah, dll.):
 * No. 27, 85, 32, 73, 81, 82.
 * Dijalankan ke rumahpilah_test dengan DATABASE_URL eksplisit.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit
} from '../savings/test-support';

let prisma: PrismaService;
let waste: ReturnType<typeof buildWasteService>;

const DAY = 24 * 60 * 60 * 1000;

async function setupDepositScenario() {
  const komunitas = await makeKomunitas(prisma, 0);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const item = await makeCatalogItem(prisma, {
    komunitasId: komunitas.id,
    currentPrice: 4000,
    createdAt: new Date(Date.now() - 40 * DAY)
  });
  const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
  const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  return { komunitas, anggota, petugas, pengurus, item, petugasAuth, pengurusAuth };
}

describe('Keputusan tim Batch 2: koreksi setoran', () => {
  before(async () => {
    prisma = await createTestPrisma();
    waste = buildWasteService(prisma, { ledgerWrite: false });
  });

  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  // ---------------- No. 27: koreksi tanggal timbang pada setoran SUBMITTED ----------------
  describe('No. 27: koreksi tanggal timbang untuk setoran belum disahkan', () => {
    it('koreksi_tanggal_timbang_pada_SUBMITTED_menghitung_ulang_harga_dan_VERIFIED_ditolak', async () => {
      const s = await setupDepositScenario();
      // Harga 2500 berlaku sampai 5 hari lalu; sesudahnya harga terkini 4000.
      await prisma.wasteCatalogPriceHistory.create({
        data: { itemId: s.item.id, price: 2500, effectiveDate: new Date(Date.now() - 5 * DAY) }
      });

      const tx = await prisma.wasteTransaction.create({
        data: {
          komunitasId: s.komunitas.id,
          petugasMembershipId: s.petugas.id,
          anggotaMembershipId: s.anggota.id,
          wasteType: 'PLASTIK',
          status: 'SUBMITTED',
          weighedAt: new Date(Date.now() - 1 * DAY),
          totalWeightKg: 2,
          totalValue: 8000,
          lines: {
            create: [
              {
                catalogItemId: s.item.id,
                material: 'Botol plastik',
                wasteType: 'PLASTIK',
                direction: 'OUTPUT',
                qty: 2,
                uom: 'KG',
                unitPrice: 4000,
                subtotal: 8000
              }
            ]
          }
        }
      });
      trackDeposit(tx.id);

      const newDate = new Date(Date.now() - 10 * DAY);
      const updated = await waste.service.correctByStaff(
        tx.id,
        {
          totalWeightKg: 2,
          weighedAt: newDate.toISOString(),
          lines: [
            {
              catalogItemId: s.item.id,
              material: 'Botol plastik',
              wasteType: 'PLASTIK',
              qty: 2,
              uom: 'KG',
              unitPrice: 4000
            }
          ]
        } as never,
        s.petugasAuth
      );

      assert.equal(Number(updated.totalValue), 5000, 'nilai harus dihitung ulang memakai harga pada tanggal timbang baru (2 x 2500)');
      const stored = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: tx.id } });
      assert.equal(stored.weighedAt?.toISOString().slice(0, 10), newDate.toISOString().slice(0, 10));

      // Setelah VERIFIED, koreksi tanggal timbang harus ditolak 400
      await waste.service.updateStatus(tx.id, 'VERIFIED', s.pengurusAuth);
      await assert.rejects(
        waste.service.correctByStaff(
          tx.id,
          {
            totalWeightKg: 2,
            weighedAt: new Date(Date.now() - 2 * DAY).toISOString(),
            lines: [
              {
                catalogItemId: s.item.id,
                material: 'Botol plastik',
                wasteType: 'PLASTIK',
                qty: 2,
                uom: 'KG',
                unitPrice: 2500
              }
            ]
          } as never,
          s.pengurusAuth
        ),
        (err: { status?: number }) => err.status === 400
      );
    });
  });

  // ---------------- No. 85: koreksi sederhana untuk setoran lama tanpa rincian barang ----------------
  describe('No. 85: koreksi sederhana (jenis, berat, tanggal) untuk setoran lama tanpa baris item', () => {
    it('setoran_tanpa_baris_bisa_dikoreksi_jenis_berat_tanggal_sedangkan_setoran_berbaris_wajib_lines', async () => {
      const s = await setupDepositScenario();
      // Setoran lama tanpa rincian barang (mis. pindahan buku manual)
      const legacy = await prisma.wasteTransaction.create({
        data: {
          komunitasId: s.komunitas.id,
          petugasMembershipId: s.petugas.id,
          anggotaMembershipId: s.anggota.id,
          wasteType: 'PLASTIK',
          status: 'SUBMITTED',
          weighedAt: new Date(Date.now() - 2 * DAY),
          totalWeightKg: 3,
          totalValue: 9000
        }
      });
      trackDeposit(legacy.id);

      const newDate = new Date(Date.now() - 6 * DAY);
      const res = await waste.service.correctByStaff(
        legacy.id,
        {
          wasteType: 'KERTAS',
          totalWeightKg: 5.5,
          weighedAt: newDate.toISOString(),
          notes: 'Koreksi dari buku manual'
        } as never,
        s.petugasAuth
      );
      assert.equal(res.wasteType, 'KERTAS');
      assert.equal(res.totalWeightKg, 5.5);
      const storedLegacy = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: legacy.id }, include: { lines: true } });
      assert.equal(storedLegacy.lines.length, 0);
      assert.equal(storedLegacy.weighedAt?.toISOString().slice(0, 10), newDate.toISOString().slice(0, 10));

      // Setelah VERIFIED, koreksi berat pada setoran lama tetap menghitung ulang poin
      await waste.service.updateStatus(legacy.id, 'VERIFIED', s.pengurusAuth);
      await waste.settle();
      await waste.service.correctByStaff(legacy.id, { wasteType: 'BESI', totalWeightKg: 8 } as never, s.pengurusAuth);
      const afterVerified = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: legacy.id } });
      assert.equal(afterVerified.wasteType, 'BESI');
      assert.equal(Number(afterVerified.totalWeightKg), 8);

      // Setoran baru yang sudah punya baris item TETAP wajib menyertakan lines saat dikoreksi (tolak 400 bila kosong)
      const withLines = await waste.service.create(
        {
          komunitasId: s.komunitas.id,
          anggotaMembershipId: s.anggota.id,
          totalWeightKg: 1,
          lines: [{ catalogItemId: s.item.id, material: 'Botol', wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 4000 }]
        } as never,
        s.petugasAuth
      );
      trackDeposit(withLines.id);
      await waste.settle();
      await assert.rejects(
        waste.service.correctByStaff(withLines.id, { wasteType: 'KERTAS', totalWeightKg: 2 } as never, s.pengurusAuth),
        (err: { status?: number }) => err.status === 400
      );
    });
  });
});
