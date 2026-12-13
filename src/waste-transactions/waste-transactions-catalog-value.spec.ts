/**
 * Tes Task 4b (PR 2, K10, SEMENTARA): nilai setoran dihitung SERVER dari harga katalog pada T = weighedAt ?? createdAt.
 * Berjalan di rumahpilah_test dengan SAVINGS_LEDGER_WRITE menyala hanya di dalam tes ini.
 * Jalankan: pnpm test:savings
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../prisma/prisma.service';
import { depositPoints } from '../point-rules/point-rules.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit,
  type TestLine
} from '../savings/test-support';

let prisma: PrismaService;
let waste: ReturnType<typeof buildWasteService>;

const DAY = 24 * 60 * 60 * 1000;

async function scenario(
  lines: (items: { id: string }[]) => TestLine[],
  opts: { prices?: (number | null)[]; weighedAt?: Date | null; itemCreatedAt?: Date } = {}
) {
  const komunitas = await makeKomunitas(prisma);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const items = [];
  for (const price of opts.prices ?? [14300]) {
    items.push(await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: price, createdAt: opts.itemCreatedAt }));
  }
  const deposit = await makeDepositWithLines(prisma, {
    komunitasId: komunitas.id,
    petugasMembershipId: petugas.id,
    anggotaMembershipId: anggota.id,
    lines: lines(items),
    weighedAt: opts.weighedAt
  });
  const verifier = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  return { komunitas, anggota, deposit, items, verifier };
}

const ledger = (membershipId: string) => prisma.savingsLedgerEntry.findMany({ where: { membershipId }, orderBy: { seq: 'asc' } });
const statusOf = async (id: string) => (await prisma.wasteTransaction.findUniqueOrThrow({ where: { id } })).status;
const conflictData = (err: unknown) => (err as { getResponse(): { data: Record<string, unknown> } }).getResponse().data;

describe('Nilai katalog server (Task 4b, K10)', () => {
  before(async () => {
    prisma = await createTestPrisma();
    waste = buildWasteService(prisma, { ledgerWrite: true });
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('nilai_sama_dengan_katalog_lolos_tanpa_konflik', async () => {
    const s = await scenario((i) => [{ catalogItemId: i[0].id, qty: 2, unitPrice: 14300 }]);
    const r = await waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier);
    assert.equal(r.status, 'VERIFIED');
    assert.deepEqual(
      (await ledger(s.anggota.id)).map((e) => Number(e.amount)),
      [28600]
    );
  });

  it('nilai_berbeda_mengembalikan_409_dengan_rincian_dan_tidak_menulis_apa_pun', async () => {
    const s = await scenario((i) => [{ catalogItemId: i[0].id, qty: 2, unitPrice: 15000 }]); // tercatat 30000, katalog 28600
    await assert.rejects(waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier), (err: unknown) => {
      const d = conflictData(err);
      assert.equal(d.kode, 'NILAI_BERBEDA');
      assert.equal(d.nilaiTercatat, 30000);
      assert.equal(d.nilaiKatalog, 28600);
      assert.equal(d.selisih, -1400);
      assert.equal((d.baris as unknown[]).length, 1);
      return true;
    });
    await waste.settle();
    assert.equal(await statusOf(s.deposit.id), 'SUBMITTED');
    assert.equal((await ledger(s.anggota.id)).length, 0);
    assert.equal(await prisma.pointsLedgerEntry.count({ where: { transactionId: s.deposit.id } }), 0);
    assert.equal(await prisma.auditLog.count({ where: { entityId: s.deposit.id } }), 0, 'tidak ada audit log tertulis');
  });

  it('keputusan_pakai_katalog_menyelaraskan_baris_totalValue_dan_menulis_audit', async () => {
    const s = await scenario((i) => [{ catalogItemId: i[0].id, qty: 2, unitPrice: 15000 }]);
    const r = await waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier, undefined, 'PAKAI_KATALOG');
    assert.equal(r.status, 'VERIFIED');
    const tx = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: s.deposit.id }, include: { lines: true } });
    assert.equal(Number(tx.totalValue), 28600);
    assert.equal(Number(tx.lines[0].unitPrice), 14300);
    assert.equal(Number(tx.lines[0].subtotal), 28600);
    const audit = await prisma.auditLog.findMany({ where: { entityId: s.deposit.id, action: 'WASTE_TRANSACTION_VALUE_ALIGNED' } });
    assert.equal(audit.length, 1);
    assert.deepEqual(audit[0].diff, { sebelum: 30000, sesudah: 28600, keputusan: 'PAKAI_KATALOG' });
    assert.deepEqual(
      (await ledger(s.anggota.id)).map((e) => Number(e.amount)),
      [28600]
    );
  });

  it('baris_tanpa_katalog_atau_harga_kosong_ditolak_sesuai_K10b', async () => {
    const a = await scenario(() => [{ catalogItemId: null, qty: 1, unitPrice: 5000 }]);
    await assert.rejects(waste.service.updateStatus(a.deposit.id, 'VERIFIED', a.verifier), (err: unknown) => {
      assert.equal(conflictData(err).kode, 'NILAI_TIDAK_DAPAT_DINILAI');
      return true;
    });
    const b = await scenario((i) => [{ catalogItemId: i[0].id, qty: 1, unitPrice: 5000 }], { prices: [null] });
    await assert.rejects(waste.service.updateStatus(b.deposit.id, 'VERIFIED', b.verifier), (err: unknown) => {
      assert.equal(conflictData(err).kode, 'NILAI_TIDAK_DAPAT_DINILAI');
      return true;
    });
    // PAKAI_KATALOG tidak membuka jalan untuk baris yang tidak dapat dinilai: tidak menebak harga.
    await assert.rejects(
      waste.service.updateStatus(a.deposit.id, 'VERIFIED', a.verifier, undefined, 'PAKAI_KATALOG'),
      /tidak dapat dihitung dari katalog/
    );
    assert.equal(await statusOf(a.deposit.id), 'SUBMITTED');
    assert.equal((await ledger(a.anggota.id)).length, 0);
  });

  it('harga_katalog_berubah_setelah_tanggal_timbang_tidak_mengubah_nilai', async () => {
    const weighedAt = new Date(Date.now() - 10 * DAY);
    const s = await scenario((i) => [{ catalogItemId: i[0].id, qty: 2, unitPrice: 10000 }], {
      prices: [12000], // harga SEKARANG
      weighedAt,
      itemCreatedAt: new Date(Date.now() - 60 * DAY)
    });
    // Harga lama 10000 berlaku sampai 5 hari lalu (setelah tanggal timbang); riwayat menyimpan harga LAMA dengan effectiveDate = saat perubahan.
    await prisma.wasteCatalogPriceHistory.create({
      data: { itemId: s.items[0].id, price: 10000, effectiveDate: new Date(Date.now() - 5 * DAY) }
    });
    const r = await waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier);
    assert.equal(r.status, 'VERIFIED');
    assert.deepEqual(
      (await ledger(s.anggota.id)).map((e) => Number(e.amount)),
      [20000],
      'dinilai dengan harga pada tanggal timbang, bukan harga sekarang 12000'
    );
  });

  it('tanggal_timbang_lebih_tua_dari_riwayat_harga_mengembalikan_409', async () => {
    const s = await scenario((i) => [{ catalogItemId: i[0].id, qty: 1, unitPrice: 10000 }], { weighedAt: new Date(Date.now() - 30 * DAY) });
    await assert.rejects(waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier), (err: unknown) => {
      const d = conflictData(err);
      assert.equal(d.kode, 'NILAI_TIDAK_DAPAT_DINILAI');
      assert.equal((d.barisTanpaHarga as { reason: string }[])[0].reason, 'TANGGAL_SEBELUM_RIWAYAT_HARGA');
      return true;
    });
    assert.equal(await statusOf(s.deposit.id), 'SUBMITTED');
  });

  it('setoran_tanpa_weighedAt_memakai_createdAt', async () => {
    // weighedAt null: T = createdAt (sekarang). Item dibuat 1 jam lalu, harga lama 9000 berlaku sampai 30 menit lalu, sekarang 10000.
    const s = await scenario((i) => [{ catalogItemId: i[0].id, qty: 1, unitPrice: 10000 }], {
      prices: [10000],
      weighedAt: null,
      itemCreatedAt: new Date(Date.now() - 3600_000)
    });
    await prisma.wasteCatalogPriceHistory.create({
      data: { itemId: s.items[0].id, price: 9000, effectiveDate: new Date(Date.now() - 1800_000) }
    });
    await waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier);
    const [row] = await ledger(s.anggota.id);
    assert.equal(Number(row.amount), 10000, 'memakai harga pada createdAt (10000), bukan harga lama 9000');
    assert.equal(row.occurredAt.getTime(), s.deposit.createdAt.getTime(), 'occurredAt = createdAt');
  });

  it('poin_tidak_berubah_oleh_penyelarasan', async () => {
    const s = await scenario((i) => [{ catalogItemId: i[0].id, qty: 2, unitPrice: 15000 }]);
    await waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier, undefined, 'PAKAI_KATALOG');
    await waste.settle();
    const earn = await prisma.pointsLedgerEntry.findMany({ where: { transactionId: s.deposit.id, type: 'EARN' } });
    const rules = await prisma.pointRule.findUniqueOrThrow({ where: { id: 'default' } });
    assert.equal(earn.length, 1);
    assert.equal(earn[0].points, depositPoints(2, rules), 'poin = depositPoints(berat), tidak bergantung nilai rupiah');
  });

  it('item_katalog_komunitas_lain_dan_satuan_beda_tidak_dapat_dinilai', async () => {
    const s = await scenario((i) => [{ catalogItemId: i[0].id, qty: 1, unitPrice: 14300 }]);
    // Item dengan harga lebih tinggi milik komunitas LAIN dipasang pada baris setoran ini.
    const other = await makeKomunitas(prisma);
    const foreign = await makeCatalogItem(prisma, { komunitasId: other.id, currentPrice: 20000 });
    await prisma.wasteTransactionLine.updateMany({
      where: { transactionId: s.deposit.id },
      data: { catalogItemId: foreign.id, unitPrice: 20000, subtotal: 20000 }
    });
    await prisma.wasteTransaction.update({ where: { id: s.deposit.id }, data: { totalValue: 20000 } });
    await assert.rejects(waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier), (err: unknown) => {
      assert.equal(conflictData(err).kode, 'NILAI_TIDAK_DAPAT_DINILAI');
      assert.equal((conflictData(err).barisTanpaHarga as { reason: string }[])[0].reason, 'ITEM_TIDAK_DITEMUKAN');
      return true;
    });
    assert.equal((await ledger(s.anggota.id)).length, 0);
    // Satuan baris (PCS) tidak sama dengan satuan item (KG).
    const mine = await makeCatalogItem(prisma, { komunitasId: s.komunitas.id, currentPrice: 5000 });
    const cv = await waste.service.computeCatalogValue(
      [{ catalogItemId: mine.id, material: 'x', qty: 2, uom: 'PCS', unitPrice: 5000 }],
      new Date(),
      s.komunitas.id
    );
    assert.equal(cv.unresolvedCount, 1);
    assert.equal(cv.lines[0].reason, 'SATUAN_BEDA');
  });

  it('priceTiers_diabaikan', async () => {
    const komunitas = await makeKomunitas(prisma);
    const item = await makeCatalogItem(prisma, {
      komunitasId: komunitas.id,
      currentPrice: 14300,
      priceTiers: [{ minQty: 1, price: 99999 }]
    });
    const cv = await waste.service.computeCatalogValue(
      [{ catalogItemId: item.id, material: 'x', qty: 2, uom: 'KG', unitPrice: 14300 }],
      new Date()
    );
    assert.equal(cv.total, 28600);
  });

  it('baris_INPUT_tidak_dihitung', async () => {
    const s = await scenario((i) => [
      { catalogItemId: i[0].id, qty: 2, unitPrice: 14300 },
      { catalogItemId: i[0].id, qty: 5, unitPrice: 14300, direction: 'INPUT' }
    ]);
    const r = await waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier);
    assert.equal(r.status, 'VERIFIED');
    assert.deepEqual(
      (await ledger(s.anggota.id)).map((e) => Number(e.amount)),
      [28600]
    );
  });

  // Perbaikan 3 (UY01): create kini menilai baris ber-katalog dengan harga katalog pada tanggal timbang, jadi harga kiriman yang
  // berbeda tidak lagi menimbulkan konflik; jalur nilaiKonflik (201 SUBMITTED, bukan 409) tetap untuk baris yang tidak dapat dinilai.
  it('create_dengan_harga_kiriman_berbeda_dinilai_server_dengan_harga_katalog', async () => {
    const komunitas = await makeKomunitas(prisma);
    const anggotaUser = await makeUser(prisma);
    const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
    const petugasUser = await makeUser(prisma);
    const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
    const item = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 14300 });
    const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
    const res = await waste.service.create(
      {
        komunitasId: komunitas.id,
        anggotaMembershipId: anggota.id,
        totalWeightKg: 2,
        lines: [{ catalogItemId: item.id, material: 'Bahan uji', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 15000 }]
      } as never,
      petugasAuth
    );
    trackDeposit((res as { id: string }).id);
    assert.equal(res.status, 'VERIFIED');
    assert.equal(res.totalValue, 28600);
    assert.deepEqual(
      (await ledger(anggota.id)).map((e) => Number(e.amount)),
      [28600]
    );
  });

  it('create_dengan_baris_tidak_dapat_dinilai_tetap_tersimpan_menunggu_bukan_409', async () => {
    const komunitas = await makeKomunitas(prisma);
    const anggotaUser = await makeUser(prisma);
    const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
    const petugasUser = await makeUser(prisma);
    const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
    const item = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: null });
    const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
    const res = await waste.service.create(
      {
        komunitasId: komunitas.id,
        anggotaMembershipId: anggota.id,
        totalWeightKg: 2,
        lines: [{ catalogItemId: item.id, material: 'Bahan uji', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 15000 }]
      } as never,
      petugasAuth
    );
    trackDeposit((res as { id: string }).id);
    assert.equal(res.status, 'SUBMITTED', 'tersimpan menunggu verifikasi, bukan error');
    assert.equal((res as unknown as { nilaiKonflik: { kode: string } }).nilaiKonflik.kode, 'NILAI_TIDAK_DAPAT_DINILAI');
    assert.equal(await prisma.wasteTransaction.count({ where: { komunitasId: komunitas.id } }), 1);
    assert.equal((await ledger(anggota.id)).length, 0);
  });

  it('priceAt_memakai_riwayat_harga_pada_waktu_T', async () => {
    const catalog = new WasteCatalogService(prisma);
    const komunitas = await makeKomunitas(prisma);
    const item = await makeCatalogItem(prisma, {
      komunitasId: komunitas.id,
      currentPrice: 300,
      createdAt: new Date(Date.now() - 40 * DAY)
    });
    await prisma.wasteCatalogPriceHistory.createMany({
      data: [
        { itemId: item.id, price: 100, effectiveDate: new Date(Date.now() - 30 * DAY) }, // 100 berlaku dari createdAt sampai 30 hari lalu
        { itemId: item.id, price: 200, effectiveDate: new Date(Date.now() - 10 * DAY) } // 200 berlaku 30 sampai 10 hari lalu; sesudahnya 300
      ]
    });
    const at = (daysAgo: number) => catalog.priceAt([item.id], new Date(Date.now() - daysAgo * DAY)).then((m) => m.get(item.id));
    assert.equal(await at(35), 100);
    assert.equal(await at(20), 200);
    assert.equal(await at(1), 300);
    assert.equal(await at(50), null, 'lebih tua dari createdAt item: tidak dapat dinilai');
    assert.equal((await catalog.priceAt(['id-tidak-ada'], new Date())).get('id-tidak-ada'), null);
  });
});
