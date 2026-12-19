/**
 * Tes Perbaikan 3 (setoran dan poin): D06, UP01 (sisi BE), D20, UY01, UG01. Berjalan di rumahpilah_test dengan
 * SAVINGS_LEDGER_WRITE MATI (bawaan). Jalankan: pnpm exec tsx --test src/waste-transactions/waste-transactions-setoran-poin.spec.ts
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../prisma/prisma.service';
import { depositPoints, PointRulesService } from '../point-rules/point-rules.service';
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

async function scenario() {
  const komunitas = await makeKomunitas(prisma);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const item = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 3000, createdAt: new Date(Date.now() - 40 * DAY) });
  const pcsItem = await makeCatalogItem(prisma, {
    komunitasId: komunitas.id,
    currentPrice: 500,
    createdAt: new Date(Date.now() - 40 * DAY)
  });
  await prisma.wasteCatalogItem.update({ where: { id: pcsItem.id }, data: { uom: 'PCS' } });
  const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
  const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  const anggotaAuth = authUser(anggotaUser.id, [{ membershipId: anggota.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]);
  return { komunitas, anggota, anggotaUser, pengurus, petugas, petugasUser, item, pcsItem, petugasAuth, pengurusAuth, anggotaAuth };
}

type Line = { catalogItemId?: string; qty: number; uom: 'KG' | 'PCS'; unitPrice: number; direction?: 'INPUT' | 'OUTPUT' };
const line = (l: Line) => ({ material: 'Bahan uji', wasteType: 'PLASTIK' as const, ...l });

async function record(
  s: Awaited<ReturnType<typeof scenario>>,
  lines: Line[],
  totalWeightKg: number,
  extra: { weighedAt?: string; anggotaMembershipId?: string } = {}
) {
  const res = await waste.service.create(
    {
      komunitasId: s.komunitas.id,
      anggotaMembershipId: extra.anggotaMembershipId ?? s.anggota.id,
      totalWeightKg,
      lines: lines.map(line),
      ...(extra.weighedAt ? { weighedAt: extra.weighedAt } : {})
    } as never,
    s.petugasAuth
  );
  trackDeposit(res.id);
  await waste.settle();
  return res;
}

const rules = () => new PointRulesService(prisma).get();
const earnSum = async (transactionId: string) =>
  (await prisma.pointsLedgerEntry.findMany({ where: { transactionId, type: 'EARN' } })).reduce((s, e) => s + e.points, 0);
const ledgerOf = (membershipId: string) => prisma.pointsLedgerEntry.findMany({ where: { membershipId }, orderBy: { createdAt: 'asc' } });
/** Saldo terakhir = jumlah semua baris (rantai balanceAfter utuh). */
async function assertChain(membershipId: string) {
  const rows = await ledgerOf(membershipId);
  let running = 0;
  for (const r of rows) {
    running += r.type === 'REDEEM' ? -r.points : r.points;
    assert.equal(r.balanceAfter, running, `rantai saldo putus pada baris ${r.type} ${r.points}`);
  }
  return running;
}
const stored = (id: string) => prisma.wasteTransaction.findUniqueOrThrow({ where: { id }, include: { lines: true } });

describe('Perbaikan 3: setoran dan poin', () => {
  before(async () => {
    prisma = await createTestPrisma();
    waste = buildWasteService(prisma, { ledgerWrite: false });
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  // ---------------- D06: berat total diturunkan server dari baris ----------------
  describe('D06 berat total dari baris', () => {
    it('berat_tersimpan_dari_baris_KG_dan_total_klien_harus_cocok', async () => {
      const s = await scenario();
      const r = await rules();
      const res = await record(s, [{ catalogItemId: s.item.id, qty: 1, uom: 'KG', unitPrice: 3000 }], 1);
      assert.equal(res.status, 'VERIFIED');
      assert.equal(Number((await stored(res.id)).totalWeightKg), 1);
      assert.equal(await earnSum(res.id), depositPoints(1, r));
      assert.equal(await assertChain(s.anggota.id), depositPoints(1, r));
    });

    it('UP01_baris_PCS_tidak_dihitung_sebagai_kg', async () => {
      const s = await scenario();
      const r = await rules();
      const res = await record(
        s,
        [
          { catalogItemId: s.item.id, qty: 1, uom: 'KG', unitPrice: 3000 },
          { catalogItemId: s.pcsItem.id, qty: 3, uom: 'PCS', unitPrice: 500 }
        ],
        4
      );
      assert.equal(Number((await stored(res.id)).totalWeightKg), 1);
      assert.equal(await earnSum(res.id), depositPoints(1, r));
      // Rincian per jenis (kartu "Masuk hari ini" di Pendataan) juga hanya menghitung kg.
      assert.deepEqual(
        res.wasteTypeBreakdown?.map((b) => b.weightKg),
        [1]
      );
    });

    it('baris_INPUT_tidak_ikut_berat_total', async () => {
      const s = await scenario();
      const res = await record(
        s,
        [
          { qty: 2.5, uom: 'KG', unitPrice: 0, direction: 'INPUT' },
          { qty: 1.5, uom: 'KG', unitPrice: 0, direction: 'OUTPUT' },
          { qty: 1, uom: 'KG', unitPrice: 0, direction: 'OUTPUT' }
        ],
        5
      );
      assert.equal(Number((await stored(res.id)).totalWeightKg), 2.5);
    });

    it('koreksi_dan_lapor_mandiri_juga_menurunkan_berat_dari_baris', async () => {
      const s = await scenario();
      const r = await rules();
      const res = await record(s, [{ catalogItemId: s.item.id, qty: 1, uom: 'KG', unitPrice: 3000 }], 1);
      await waste.service.correctByStaff(
        res.id,
        { totalWeightKg: 2, lines: [line({ catalogItemId: s.item.id, qty: 2, uom: 'KG', unitPrice: 3000 })] } as never,
        s.pengurusAuth
      );
      await waste.settle();
      assert.equal(Number((await stored(res.id)).totalWeightKg), 2);
      assert.equal(await earnSum(res.id), depositPoints(2, r));

      // Keputusan tim No. 33 & 58: lapor mandiri diatur per komunitas (bawaan mati); nyalakan pada komunitas uji ini.
      await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { selfReportEnabled: true } });
      const self = await waste.service.createSelfReport(
        {
          komunitasId: s.komunitas.id,
          totalWeightKg: 4.5,
          lines: [
            line({ catalogItemId: s.pcsItem.id, qty: 4, uom: 'PCS', unitPrice: 500 }),
            line({ catalogItemId: s.item.id, qty: 0.5, uom: 'KG', unitPrice: 3000 })
          ]
        } as never,
        s.anggotaAuth
      );
      trackDeposit(self.id);
      assert.equal(Number((await stored(self.id)).totalWeightKg), 0.5);
      await waste.service.updateSelfReport(
        self.id,
        { totalWeightKg: 1.25, lines: [line({ catalogItemId: s.item.id, qty: 1.25, uom: 'KG', unitPrice: 3000 })] } as never,
        s.anggotaAuth
      );
      assert.equal(Number((await stored(self.id)).totalWeightKg), 1.25);
    });
  });

  // ---------------- D20: keanggotaan penerima divalidasi ----------------
  describe('D20 keanggotaan penerima', () => {
    it('keanggotaan_INACTIVE_ditolak_4xx_tanpa_setoran_dan_poin', async () => {
      const s = await scenario();
      await prisma.komunitasMembership.update({ where: { id: s.anggota.id }, data: { status: 'INACTIVE' } });
      await assert.rejects(
        record(s, [{ catalogItemId: s.item.id, qty: 1, uom: 'KG', unitPrice: 3000 }], 1),
        (e: { status?: number }) => e.status === 400
      );
      assert.equal(await prisma.wasteTransaction.count({ where: { komunitasId: s.komunitas.id } }), 0);
      assert.equal((await ledgerOf(s.anggota.id)).length, 0);
    });

    it('keanggotaan_bukan_ANGGOTA_ditolak_4xx', async () => {
      const s = await scenario();
      await assert.rejects(
        record(s, [{ catalogItemId: s.item.id, qty: 1, uom: 'KG', unitPrice: 3000 }], 1, { anggotaMembershipId: s.pengurus.id }),
        (e: { status?: number }) => e.status === 400
      );
      assert.equal(await prisma.wasteTransaction.count({ where: { komunitasId: s.komunitas.id } }), 0);
    });

    it('keanggotaan_tidak_ada_ditolak_4xx_bukan_500', async () => {
      const s = await scenario();
      await assert.rejects(
        record(s, [{ catalogItemId: s.item.id, qty: 1, uom: 'KG', unitPrice: 3000 }], 1, { anggotaMembershipId: 'tidak-ada' }),
        (e: { status?: number }) => e.status === 400
      );
    });
  });

  // ---------------- UY01: harga baris = harga pada tanggal timbang ----------------
  describe('UY01 harga pada tanggal timbang', () => {
    it('setoran_bertanggal_mundur_memakai_harga_pada_tanggal_itu_bukan_harga_kiriman', async () => {
      const s = await scenario();
      // Riwayat: 2500 berlaku sampai 1 jam lalu; sesudahnya harga terkini 3000.
      await prisma.wasteCatalogPriceHistory.create({
        data: { itemId: s.item.id, price: 2500, effectiveDate: new Date(Date.now() - 60 * 60 * 1000) }
      });
      const weighedAt = new Date(Date.now() - 2 * DAY).toISOString();
      const res = await record(s, [{ catalogItemId: s.item.id, qty: 2, uom: 'KG', unitPrice: 3000 }], 2, { weighedAt });
      const t = await stored(res.id);
      assert.equal(Number(t.lines[0].unitPrice), 2500);
      assert.equal(Number(t.lines[0].subtotal), 5000);
      assert.equal(Number(t.totalValue), 5000);
    });

    it('harga_kiriman_klien_yang_berbeda_diganti_harga_katalog_saat_ini', async () => {
      const s = await scenario();
      const res = await record(s, [{ catalogItemId: s.item.id, qty: 2, uom: 'KG', unitPrice: 999999 }], 2);
      assert.equal(Number((await stored(res.id)).totalValue), 6000);
    });

    it('koreksi_menilai_dengan_harga_pada_tanggal_timbang_asli', async () => {
      const s = await scenario();
      await prisma.wasteCatalogPriceHistory.create({
        data: { itemId: s.item.id, price: 2500, effectiveDate: new Date(Date.now() - 60 * 60 * 1000) }
      });
      const weighedAt = new Date(Date.now() - 2 * DAY).toISOString();
      const res = await record(s, [{ catalogItemId: s.item.id, qty: 2, uom: 'KG', unitPrice: 2500 }], 2, { weighedAt });
      await waste.service.correctByStaff(
        res.id,
        { totalWeightKg: 3, lines: [line({ catalogItemId: s.item.id, qty: 3, uom: 'KG', unitPrice: 3000 })] } as never,
        s.pengurusAuth
      );
      await waste.settle();
      assert.equal(Number((await stored(res.id)).totalValue), 7500);
    });

    it('baris_dengan_satuan_beda_dari_item_katalog_tidak_dinilai_dengan_harga_item', async () => {
      const s = await scenario();
      // pcsItem berharga Rp 500/PCS; baris mengaku KG: harga per PCS tidak boleh dipakai untuk kg.
      const res = await record(s, [{ catalogItemId: s.pcsItem.id, qty: 2, uom: 'KG', unitPrice: 700 }], 2);
      assert.equal(Number((await stored(res.id)).totalValue), 1400);
    });

    it('baris_tanpa_harga_katalog_pada_tanggal_itu_tetap_memakai_nilai_tercatat', async () => {
      const s = await scenario();
      const noPrice = await makeCatalogItem(prisma, { komunitasId: s.komunitas.id, currentPrice: null });
      const res = await record(s, [{ catalogItemId: noPrice.id, qty: 1, uom: 'KG', unitPrice: 1200 }], 1);
      assert.equal(Number((await stored(res.id)).totalValue), 1200);
    });
  });

  // ---------------- UG01: koreksi ganda tidak menggandakan poin ----------------
  describe('UG01 koreksi ganda', () => {
    it('dua_koreksi_bersamaan_poin_akhir_sesuai_satu_koreksi', async () => {
      const s = await scenario();
      const r = await rules();
      const res = await record(s, [{ catalogItemId: s.item.id, qty: 1, uom: 'KG', unitPrice: 3000 }], 1);
      assert.equal(await earnSum(res.id), depositPoints(1, r));
      const body = { totalWeightKg: 3, lines: [line({ catalogItemId: s.item.id, qty: 3, uom: 'KG', unitPrice: 3000 })] } as never;
      // Koreksi tanpa perubahan kini 400 ("Tidak ada perubahan"): satu menang, satu ditolak; poin tetap satu koreksi.
      const hasil = await Promise.allSettled([
        waste.service.correctByStaff(res.id, body, s.pengurusAuth),
        waste.service.correctByStaff(res.id, body, s.pengurusAuth)
      ]);
      assert.equal(hasil.filter((h) => h.status === 'fulfilled').length, 1);
      assert.equal(hasil.filter((h) => h.status === 'rejected' && /Tidak ada perubahan/.test(String(h.reason?.message))).length, 1);
      await waste.settle();
      assert.equal(await earnSum(res.id), depositPoints(3, r));
      assert.equal(await assertChain(s.anggota.id), depositPoints(3, r));
      assert.equal(await prisma.pointsLedgerEntry.count({ where: { transactionId: res.id, type: 'EARN' } }), 1);
    });

    it('koreksi_kedua_yang_identik_tidak_menulis_apa_pun', async () => {
      const s = await scenario();
      const r = await rules();
      const res = await record(s, [{ catalogItemId: s.item.id, qty: 1, uom: 'KG', unitPrice: 3000 }], 1);
      const body = { totalWeightKg: 2, lines: [line({ catalogItemId: s.item.id, qty: 2, uom: 'KG', unitPrice: 3000 })] } as never;
      await waste.service.correctByStaff(res.id, body, s.pengurusAuth);
      await waste.settle();
      const rowsBefore = (await ledgerOf(s.anggota.id)).length;
      assert.equal((await waste.service.previewCorrection(res.id, body, s.pengurusAuth)).tanpaPerubahan, true);
      await assert.rejects(() => waste.service.correctByStaff(res.id, body, s.pengurusAuth), /Tidak ada perubahan/);
      await waste.settle();
      assert.equal((await ledgerOf(s.anggota.id)).length, rowsBefore, 'tidak ada baris ledger baru');
      assert.equal(
        await prisma.auditLog.count({ where: { entityId: res.id, action: 'WASTE_TRANSACTION_CORRECTED' } }),
        1,
        'koreksi identik tidak dicatat dua kali'
      );
      const koreksi = await prisma.auditLog.findFirstOrThrow({ where: { entityId: res.id, action: 'WASTE_TRANSACTION_CORRECTED' } });
      assert.equal(koreksi.komunitasId, s.komunitas.id, 'AuditLog koreksi setoran memuat komunitasId');
      assert.equal(await earnSum(res.id), depositPoints(2, r));
      assert.equal(await assertChain(s.anggota.id), depositPoints(2, r));
    });

    it('koreksi_dengan_berat_sama_tetapi_item_berbeda_tetap_disimpan', async () => {
      const s = await scenario();
      const other = await makeCatalogItem(prisma, {
        komunitasId: s.komunitas.id,
        currentPrice: 4000,
        createdAt: new Date(Date.now() - 40 * DAY)
      });
      const res = await record(s, [{ catalogItemId: s.item.id, qty: 2, uom: 'KG', unitPrice: 3000 }], 2);
      await waste.service.correctByStaff(
        res.id,
        { totalWeightKg: 2, lines: [line({ catalogItemId: other.id, qty: 2, uom: 'KG', unitPrice: 4000 })] } as never,
        s.pengurusAuth
      );
      const t = await stored(res.id);
      assert.equal(t.lines[0].catalogItemId, other.id);
      assert.equal(Number(t.totalValue), 8000);
    });

    it('koreksi_berurutan_berbeda_tetap_benar_dan_rantai_utuh', async () => {
      const s = await scenario();
      const r = await rules();
      const res = await record(s, [{ catalogItemId: s.item.id, qty: 1, uom: 'KG', unitPrice: 3000 }], 1);
      for (const qty of [4, 2, 5]) {
        await waste.service.correctByStaff(
          res.id,
          { totalWeightKg: qty, lines: [line({ catalogItemId: s.item.id, qty, uom: 'KG', unitPrice: 3000 })] } as never,
          s.pengurusAuth
        );
      }
      await waste.settle();
      assert.equal(await earnSum(res.id), depositPoints(5, r));
      assert.equal(await assertChain(s.anggota.id), depositPoints(5, r));
    });
  });
});
