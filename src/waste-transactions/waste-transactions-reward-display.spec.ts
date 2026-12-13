/**
 * Keputusan tim No. 36: mode imbalan (rewardDisplay) disimpan pada tiap setoran saat dicatat.
 * Dijalankan hanya ke rumahpilah_test dengan DATABASE_URL eksplisit.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { SavingsService } from '../savings/savings.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDeposit,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';

let prisma: PrismaService;
const createdKomunitasIds: string[] = [];

describe('No. 36: mode imbalan tersimpan pada tiap setoran', () => {
  before(async () => {
    prisma = await createTestPrisma();
  });

  after(async () => {
    if (createdKomunitasIds.length > 0) {
      const txIds = (
        await prisma.wasteTransaction.findMany({ where: { komunitasId: { in: createdKomunitasIds } }, select: { id: true } })
      ).map((t) => t.id);
      if (txIds.length > 0) {
        await prisma.pointsLedgerEntry.deleteMany({ where: { transactionId: { in: txIds } } });
        await prisma.wasteTransaction.deleteMany({ where: { id: { in: txIds } } });
      }
    }
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('setoran_lama_tetap_RUPIAH_setelah_komunitas_ganti_ke_POINTS_dan_setoran_baru_POINTS', async () => {
    const { service } = buildWasteService(prisma, { ledgerWrite: true });
    const savingsOn = new SavingsService(prisma, { get: (key) => (key === 'SAVINGS_LEDGER_WRITE' ? 'true' : undefined) });
    const points = new PointsWalletService(prisma);
    const rates = new ExchangeRatesService(prisma);
    const komSvc = new KomunitasService(
      prisma,
      null as never,
      { notify: async () => undefined as never } as never,
      null as never,
      savingsOn,
      points
    );

    const k = await makeKomunitas(prisma, 0, 'RUPIAH');
    createdKomunitasIds.push(k.id);
    const pengurus = await makeUser(prisma);
    const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
    const petugas = await makeUser(prisma);
    const pt = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
    const anggota = await makeUser(prisma);
    const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
    const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 5000 });

    const petugasAuth = authUser(petugas.id, [{ membershipId: pt.id, komunitasId: k.id, role: 'PETUGAS' }]);
    const pengurusAuth = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
    const anggotaAuth = authUser(anggota.id, [{ membershipId: am.id, komunitasId: k.id, role: 'ANGGOTA' }]);

    // 1. Setoran petugas saat komunitas mode RUPIAH.
    const oldStaff = await service.create(
      {
        komunitasId: k.id,
        anggotaMembershipId: am.id,
        wasteType: 'PLASTIK',
        totalWeightKg: 2,
        lines: [{ catalogItemId: item.id, material: item.name, wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 5000 }]
      },
      petugasAuth
    );
    const oldStaffRow = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: oldStaff.id } });
    assert.equal(oldStaffRow.rewardDisplay, 'RUPIAH', 'setoran petugas wajib menyimpan rewardDisplay komunitas saat dicatat');

    // 2. Setoran lapor mandiri saat komunitas mode RUPIAH.
    const oldSelf = await service.createSelfReport(
      {
        komunitasId: k.id,
        wasteType: 'PLASTIK',
        totalWeightKg: 1,
        lines: [{ catalogItemId: item.id, material: item.name, wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 5000 }]
      },
      anggotaAuth
    );
    const oldSelfRow = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: oldSelf.id } });
    assert.equal(oldSelfRow.rewardDisplay, 'RUPIAH', 'lapor mandiri wajib menyimpan rewardDisplay komunitas saat dicatat');

    // 3. Komunitas berganti mode ke POINTS melalui jalur konversi No. 8.
    await rates.set(k.id, '2026-11', 100, pengurus.id);
    await komSvc.update(k.id, { rewardDisplay: 'POINTS', confirmConvertSavings: true }, pengurus.id);

    // 4. Setoran baru dicatat setelah ganti mode -> harus POINTS.
    const newStaff = await service.create(
      {
        komunitasId: k.id,
        anggotaMembershipId: am.id,
        wasteType: 'PLASTIK',
        totalWeightKg: 1,
        lines: [{ catalogItemId: item.id, material: item.name, wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 5000 }]
      },
      pengurusAuth
    );
    const newStaffRow = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: newStaff.id } });
    assert.equal(newStaffRow.rewardDisplay, 'POINTS', 'setoran baru setelah ganti mode wajib menyimpan POINTS');

    // 5. Setoran lama tetap RUPIAH di database dan di detail/daftar API.
    const oldAfterSwitch = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: oldStaff.id } });
    assert.equal(oldAfterSwitch.rewardDisplay, 'RUPIAH', 'konversi No. 8 tidak boleh mengubah rewardDisplay setoran lama');

    const oldDetail = await service.findOne(oldStaff.id, anggotaAuth);
    assert.equal(oldDetail.rewardDisplay, 'RUPIAH', 'detail setoran lama harus menampilkan mode RUPIAH');
    assert.equal((oldDetail as { depositRewardDisplay?: string | null }).depositRewardDisplay, 'RUPIAH');

    const newDetail = await service.findOne(newStaff.id, anggotaAuth);
    assert.equal(newDetail.rewardDisplay, 'POINTS', 'detail setoran baru harus menampilkan mode POINTS');
    assert.equal((newDetail as { depositRewardDisplay?: string | null }).depositRewardDisplay, 'POINTS');

    const listed = await service.findMany({ komunitasId: k.id, page: 1, pageSize: 20 }, pengurusAuth);
    const listedOld = listed.items.find((x) => x.id === oldStaff.id);
    const listedNew = listed.items.find((x) => x.id === newStaff.id);
    assert.equal(listedOld?.rewardDisplay, 'RUPIAH');
    assert.equal(listedNew?.rewardDisplay, 'POINTS');

    // 6. Koreksi setoran lama tidak mengubah rewardDisplay setoran lama.
    await service.correctByStaff(
      oldStaff.id,
      {
        notes: 'Uji koreksi berat',
        totalWeightKg: 3,
        wasteType: 'PLASTIK',
        lines: [{ catalogItemId: item.id, material: item.name, wasteType: 'PLASTIK', qty: 3, uom: 'KG', unitPrice: 5000 }]
      },
      pengurusAuth
    );
    const oldAfterCorrection = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: oldStaff.id } });
    assert.equal(oldAfterCorrection.rewardDisplay, 'RUPIAH', 'koreksi tidak boleh mengubah rewardDisplay setoran');

    // 7. Data lama dengan rewardDisplay null jatuh kembali (fallback) ke mode komunitas saat ini (POINTS).
    const legacyNull = await makeDeposit(prisma, {
      komunitasId: k.id,
      petugasMembershipId: pt.id,
      anggotaMembershipId: am.id,
      totalValue: 5000
    });
    const legacyDetail = await service.findOne(legacyNull.id, anggotaAuth);
    assert.equal(legacyDetail.rewardDisplay, 'POINTS', 'setoran tanpa rewardDisplay harus fallback ke mode komunitas');
    assert.equal((legacyDetail as { depositRewardDisplay?: string | null }).depositRewardDisplay, null);

    // Bersihkan transaksi tambahan yang dibuat lewat service (tidak tercatat di helper cleanup).
    const txIds = [oldStaff.id, oldSelf.id, newStaff.id];
    await prisma.pointsLedgerEntry.deleteMany({ where: { transactionId: { in: txIds } } });
    await prisma.wasteTransaction.deleteMany({ where: { id: { in: txIds } } });
  });
});
