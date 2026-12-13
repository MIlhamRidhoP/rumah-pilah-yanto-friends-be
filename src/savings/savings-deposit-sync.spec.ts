/**
 * Tes Task 4c (PR 2, K1/K2/K10, SEMENTARA): SETORAN/KOREKSI ledger rupiah ditulis atomik saat verifikasi, koreksi, dan hapus.
 * Berjalan di rumahpilah_test. Jalankan: pnpm test:savings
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
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser
} from './test-support';

let prisma: PrismaService;
let on: ReturnType<typeof buildWasteService>;
let off: ReturnType<typeof buildWasteService>;

async function scenario(opts: { minDeposits?: number } = {}) {
  const komunitas = await makeKomunitas(prisma, opts.minDeposits ?? 0);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const itemA = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 14300 });
  const itemB = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 9900 });
  const verifier = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
  const deposit = (lines: { id: string; qty: number }[], extra: { metadata?: object } = {}) =>
    makeDepositWithLines(prisma, {
      komunitasId: komunitas.id,
      petugasMembershipId: petugas.id,
      anggotaMembershipId: anggota.id,
      lines: lines.map((l) => ({ catalogItemId: l.id, qty: l.qty, unitPrice: l.id === itemA.id ? 14300 : 9900 })),
      ...extra
    });
  return { komunitas, anggota, anggotaUser, itemA, itemB, verifier, petugasAuth, deposit };
}

const rows = (membershipId: string) => prisma.savingsLedgerEntry.findMany({ where: { membershipId }, orderBy: { seq: 'asc' } });
const amounts = async (membershipId: string) => (await rows(membershipId)).map((r) => `${r.type}:${Number(r.amount)}`);
const correctDto = (itemId: string, qty: number, unitPrice: number, extra: Record<string, unknown> = {}) => ({
  totalWeightKg: qty,
  lines: [{ catalogItemId: itemId, material: 'Bahan uji', wasteType: 'PLASTIK' as const, qty, uom: 'KG' as const, unitPrice }],
  ...extra
});

describe('Penulisan ledger saat verifikasi, koreksi, hapus (Task 4c)', () => {
  before(async () => {
    prisma = await createTestPrisma();
    on = buildWasteService(prisma, { ledgerWrite: true });
    off = buildWasteService(prisma, { ledgerWrite: false });
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('verifikasi_menulis_satu_setoran_senilai_katalog', async () => {
    const s = await scenario();
    const d = await s.deposit([{ id: s.itemA.id, qty: 2 }]);
    await on.service.updateStatus(d.id, 'VERIFIED', s.verifier);
    const r = await rows(s.anggota.id);
    assert.equal(r.length, 1);
    assert.equal(r[0].type, 'SETORAN');
    assert.equal(Number(r[0].amount), 28600);
    assert.equal(Number(r[0].balanceAfter), 28600);
    assert.equal(r[0].sourceTransactionId, d.id);
  });

  it('verifikasi_ulang_ditolak_penjaga_dan_tidak_ada_baris_kedua', async () => {
    const s = await scenario();
    const d = await s.deposit([{ id: s.itemA.id, qty: 2 }]);
    await on.service.updateStatus(d.id, 'VERIFIED', s.verifier);
    await assert.rejects(on.service.updateStatus(d.id, 'VERIFIED', s.verifier), /sudah diverifikasi/);
    assert.equal((await rows(s.anggota.id)).length, 1);
    // Lapis kedua: indeks unik parsial menolak SETORAN kedua untuk setoran yang sama walau penjaga dilewati.
    await assert.rejects(
      prisma.$transaction((tx) =>
        on.savings.appendEntry(tx, { membershipId: s.anggota.id, type: 'SETORAN', amount: 28600, sourceTransactionId: d.id })
      ),
      /Unique constraint/
    );
    assert.equal((await rows(s.anggota.id)).length, 1);
  });

  it('koreksi_turun_menulis_koreksi_selisih_dan_baris_lama_tetap', async () => {
    const s = await scenario();
    const d = await s.deposit([{ id: s.itemA.id, qty: 2 }]); // 28600
    await on.service.updateStatus(d.id, 'VERIFIED', s.verifier);
    await on.service.correctByStaff(d.id, correctDto(s.itemB.id, 2, 9900), s.verifier); // 19800
    assert.deepEqual(await amounts(s.anggota.id), ['SETORAN:28600', 'KOREKSI:-8800']);
    const r = await rows(s.anggota.id);
    assert.equal(Number(r[0].amount), 28600, 'baris SETORAN lama tidak berubah');
    assert.equal(Number(r[1].balanceAfter), 19800);
  });

  it('koreksi_dua_kali_memakai_jumlah_ledger_bukan_totalValue_lama', async () => {
    const s = await scenario();
    const d = await s.deposit([{ id: s.itemA.id, qty: 2 }]); // 28600
    await on.service.updateStatus(d.id, 'VERIFIED', s.verifier);
    await on.service.correctByStaff(d.id, correctDto(s.itemB.id, 2, 9900), s.verifier); // -> 19800
    // totalValue sengaja dibuat menyimpang dari ledger: selisih harus dihitung dari JUMLAH LEDGER, bukan dari totalValue tersimpan.
    await prisma.wasteTransaction.update({ where: { id: d.id }, data: { totalValue: 99999 } });
    await on.service.correctByStaff(d.id, correctDto(s.itemA.id, 1, 14300), s.verifier); // -> 14300
    assert.deepEqual(await amounts(s.anggota.id), ['SETORAN:28600', 'KOREKSI:-8800', 'KOREKSI:-5500']);
    assert.equal((await on.savings.getBalance(s.anggota.id)).balance, 14300);
  });

  it('koreksi_tanpa_setoran_ledger_menulis_setoran_nilai_baru', async () => {
    const s = await scenario();
    // Setoran lama VERIFIED sebelum ledger ada (belum di-backfill).
    const d = await makeDepositWithLines(prisma, {
      komunitasId: s.komunitas.id,
      petugasMembershipId: (await prisma.komunitasMembership.findFirstOrThrow({ where: { komunitasId: s.komunitas.id, role: 'PETUGAS' } }))
        .id,
      anggotaMembershipId: s.anggota.id,
      lines: [{ catalogItemId: s.itemA.id, qty: 2, unitPrice: 14300 }],
      status: 'VERIFIED'
    });
    assert.equal((await rows(s.anggota.id)).length, 0);
    await on.service.correctByStaff(d.id, correctDto(s.itemB.id, 2, 9900), s.verifier);
    assert.deepEqual(await amounts(s.anggota.id), ['SETORAN:19800']);
  });

  it('hapus_setoran_terverifikasi_membalik_nilai_dan_tidak_menghapus_riwayat', async () => {
    const s = await scenario();
    const d = await s.deposit([{ id: s.itemA.id, qty: 2 }]);
    await on.service.updateStatus(d.id, 'VERIFIED', s.verifier);
    await on.service.remove(d.id, s.verifier);
    assert.deepEqual(await amounts(s.anggota.id), ['SETORAN:28600', 'KOREKSI:-28600']);
    assert.equal((await on.savings.getBalance(s.anggota.id)).balance, 0);
    assert.equal(
      await prisma.wasteTransaction.count({ where: { id: d.id, deletedAt: null } }),
      0,
      'setoran terhapus lunak (deletedAt terisi), baris ledger tetap'
    );
  });

  // Diubah dari 'boleh_negatif' (K2): keputusan pemilik kini saldo tidak boleh minus akibat koreksi yang menurunkan nilai.
  it('koreksi_setelah_penarikan_yang_membuat_saldo_minus_ditolak_dan_saldo_tetap', async () => {
    const s = await scenario({ minDeposits: 0 });
    const d = await s.deposit([{ id: s.itemA.id, qty: 2 }]); // 28600
    await on.service.updateStatus(d.id, 'VERIFIED', s.verifier);
    await on.savings.withdraw(s.petugasAuth, s.anggota.id, { amount: 25000, requestId: crypto.randomUUID() }); // sisa 3600
    await assert.rejects(
      on.service.correctByStaff(d.id, correctDto(s.itemB.id, 1, 9900), s.verifier), // KOREKSI -18700 akan membuat -15100
      /Koreksi ditolak: saldo tabungan anggota akan menjadi minus/
    );
    const b = await on.savings.getBalance(s.anggota.id);
    assert.equal(b.balance, 3600);
    assert.equal(b.negative, false);
    await on.savings.withdraw(s.petugasAuth, s.anggota.id, { amount: 1, requestId: crypto.randomUUID() });
    await assert.rejects(
      on.savings.withdraw(s.petugasAuth, s.anggota.id, { amount: 99999, requestId: crypto.randomUUID() }),
      /Saldo tidak cukup/
    );
  });

  it('verifikasi_dan_tolak_bersamaan_tidak_meninggalkan_setoran_pada_setoran_ditolak', async () => {
    for (let i = 0; i < 6; i++) {
      const s = await scenario();
      const d = await s.deposit([{ id: s.itemA.id, qty: 2 }]);
      const results = await Promise.allSettled([
        on.service.updateStatus(d.id, 'VERIFIED', s.verifier),
        on.service.updateStatus(d.id, 'REJECTED', s.verifier, 'salah catat')
      ]);
      await on.settle();
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'tepat satu yang menang');
      const status = (await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } })).status;
      const earn = await prisma.pointsLedgerEntry.count({ where: { transactionId: d.id, type: 'EARN' } });
      const r = await rows(s.anggota.id);
      if (status === 'VERIFIED') {
        assert.equal(r.length, 1);
        assert.equal(earn, 1);
      } else {
        assert.equal(r.length, 0, 'setoran ditolak tidak boleh meninggalkan SETORAN');
        assert.equal(earn, 0);
      }
    }
  });

  it('hapus_dan_verifikasi_bersamaan_ledger_selalu_sesuai_keadaan_setoran', async () => {
    for (let i = 0; i < 6; i++) {
      const s = await scenario();
      const d = await s.deposit([{ id: s.itemA.id, qty: 2 }]);
      await Promise.allSettled([on.service.remove(d.id, s.verifier), on.service.updateStatus(d.id, 'VERIFIED', s.verifier)]);
      await on.settle();
      const exists = (await prisma.wasteTransaction.count({ where: { id: d.id, deletedAt: null } })) === 1;
      const net = (await rows(s.anggota.id)).reduce((sum, r) => sum + Number(r.amount), 0);
      assert.equal(net, exists ? 28600 : 0, 'saldo ledger = nilai setoran bila masih ada, 0 bila terhapus');
    }
  });

  it('hapus_dengan_bacaan_status_basi_tidak_meninggalkan_setoran', async () => {
    const s = await scenario();
    const d = await s.deposit([{ id: s.itemA.id, qty: 2 }]);
    await on.service.updateStatus(d.id, 'VERIFIED', s.verifier);
    // Simulasi balapan: bacaan awal remove() melihat SUBMITTED (basi) padahal verifikasi sudah commit.
    const model = prisma.wasteTransaction as unknown as { findUnique: (a: unknown) => Promise<{ status: string } | null> };
    const original = model.findUnique.bind(model);
    let staleServed = false;
    model.findUnique = async (a: unknown) => {
      const row = await original(a);
      if (row && !staleServed) {
        staleServed = true;
        return { ...row, status: 'SUBMITTED' };
      }
      return row;
    };
    try {
      await on.service.remove(d.id, s.verifier).catch(() => undefined);
    } finally {
      model.findUnique = original;
    }
    assert.equal(staleServed, true, 'prasyarat: bacaan basi benar-benar tersaji');
    const exists = (await prisma.wasteTransaction.count({ where: { id: d.id, deletedAt: null } })) === 1;
    const net = (await rows(s.anggota.id)).reduce((sum, r) => sum + Number(r.amount), 0);
    assert.equal(net, exists ? 28600 : 0, 'ledger harus sesuai keadaan setoran (terhapus: dibalik ke 0; ditolak: tetap 28600)');
  });

  it('koreksi_tetap_menulis_koreksi_walau_keanggotaan_kini_tidak_aktif', async () => {
    const s = await scenario();
    const d = await s.deposit([{ id: s.itemA.id, qty: 2 }]); // 28600
    await on.service.updateStatus(d.id, 'VERIFIED', s.verifier);
    await prisma.komunitasMembership.update({ where: { id: s.anggota.id }, data: { status: 'INACTIVE' } });
    await on.service.correctByStaff(d.id, correctDto(s.itemB.id, 2, 9900), s.verifier); // 19800
    assert.deepEqual(await amounts(s.anggota.id), ['SETORAN:28600', 'KOREKSI:-8800']);
  });

  it('setoran_menunggu_tidak_menambah_saldo', async () => {
    const s = await scenario();
    await s.deposit([{ id: s.itemA.id, qty: 2 }]); // SUBMITTED
    assert.equal((await rows(s.anggota.id)).length, 0);
    assert.equal((await on.savings.getBalance(s.anggota.id)).balance, 0);
    // Ditolak juga tidak menulis baris.
    const rej = await s.deposit([{ id: s.itemA.id, qty: 1 }]);
    await on.service.updateStatus(rej.id, 'REJECTED', s.verifier, 'foto buram');
    assert.equal((await rows(s.anggota.id)).length, 0);
  });

  it('sakelar_mati_tidak_menulis_ledger_dan_verifikasi_tetap_berhasil', async () => {
    const s = await scenario();
    // Nilai tercatat BERBEDA dari katalog: dengan sakelar mati tidak ada penilaian katalog, tidak ada 409 (perilaku lama).
    const d = await makeDepositWithLines(prisma, {
      komunitasId: s.komunitas.id,
      petugasMembershipId: (await prisma.komunitasMembership.findFirstOrThrow({ where: { komunitasId: s.komunitas.id, role: 'PETUGAS' } }))
        .id,
      anggotaMembershipId: s.anggota.id,
      lines: [{ catalogItemId: s.itemA.id, qty: 2, unitPrice: 15000 }]
    });
    const r = await off.service.updateStatus(d.id, 'VERIFIED', s.verifier);
    assert.equal(r.status, 'VERIFIED');
    assert.equal((await rows(s.anggota.id)).length, 0);
    const tx = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } });
    assert.equal(Number(tx.totalValue), 30000, 'nilai tercatat tidak diselaraskan');
    // Koreksi dan hapus juga tidak menulis ledger bila mati.
    await off.service.correctByStaff(d.id, correctDto(s.itemB.id, 2, 9900), s.verifier);
    await off.service.remove(d.id, s.verifier);
    assert.equal((await rows(s.anggota.id)).length, 0);
  });

  it('metadata_correction_palsu_tidak_memengaruhi_saldo', async () => {
    const s = await scenario();
    // Self-report dengan metadata.correction buatan anggota (menyimpan metadata apa adanya).
    const d = await s.deposit([{ id: s.itemA.id, qty: 2 }], {
      metadata: { correction: { byUserId: 'palsu', at: new Date().toISOString() } }
    });
    await on.service.updateStatus(d.id, 'VERIFIED', s.verifier);
    assert.deepEqual(await amounts(s.anggota.id), ['SETORAN:28600'], 'tepat satu SETORAN dan tidak ada KOREKSI');
  });
});
