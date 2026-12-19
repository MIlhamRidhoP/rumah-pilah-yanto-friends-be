/**
 * Tes Task 3 (PR 2): penarikan tabungan. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:savings
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { SavingsService } from './savings.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  fakeConfig,
  makeDeposit,
  makeKomunitas,
  makeMembership,
  makeUser
} from './test-support';

let prisma: PrismaService;
let on: SavingsService; // sakelar hidup
let off: SavingsService; // sakelar mati

/** Anggota + petugas dalam satu komunitas (N = minDeposits), saldo awal `balance`, dan `deposits` setoran VERIFIED di komunitas itu. */
async function setup(opts: { minDeposits?: number; balance?: number; deposits?: number } = {}) {
  const komunitas = await makeKomunitas(prisma, opts.minDeposits ?? 7);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  for (let i = 0; i < (opts.deposits ?? 0); i++) {
    await makeDeposit(prisma, { komunitasId: komunitas.id, petugasMembershipId: petugas.id, anggotaMembershipId: anggota.id });
  }
  if (opts.balance) {
    await prisma.$transaction((tx) => on.appendEntry(tx, { membershipId: anggota.id, type: 'SALDO_AWAL', amount: opts.balance! }));
  }
  const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
  // Keputusan 2a: uang keluar hanya dicatat Pengurus komunitas itu.
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  return { komunitas, anggotaUser, anggota, petugasUser, petugas, petugasAuth, pengurusUser, pengurus, pengurusAuth };
}

const req = (amount: number, requestId = randomUUID()) => ({ amount, requestId });
const balanceOf = async (membershipId: string) => (await on.getBalance(membershipId)).balance;

describe('SavingsService.withdraw (Task 3)', () => {
  before(async () => {
    prisma = await createTestPrisma();
    on = new SavingsService(prisma, fakeConfig({ SAVINGS_LEDGER_WRITE: 'true' }));
    off = new SavingsService(prisma, fakeConfig({}));
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('withdraw_menolak_saldo_tak_cukup', async () => {
    const c = await setup({ minDeposits: 0, balance: 10000 });
    await assert.rejects(on.withdraw(c.pengurusAuth, c.anggota.id, req(10001)), /Saldo tidak cukup/);
    assert.equal(await balanceOf(c.anggota.id), 10000);
    const ok = await on.withdraw(c.pengurusAuth, c.anggota.id, req(10000));
    assert.equal(ok.balance, 0, 'tepat sama dengan saldo boleh, hasilnya nol bukan negatif');
  });

  it('withdraw_dua_permintaan_bersamaan_hanya_satu_lolos', async () => {
    const c = await setup({ minDeposits: 0, balance: 100000 });
    // Dua permintaan 60000 dari saldo 100000: tepat satu lolos.
    const pair = await Promise.allSettled([
      on.withdraw(c.pengurusAuth, c.anggota.id, req(60000)),
      on.withdraw(c.pengurusAuth, c.anggota.id, req(60000))
    ]);
    assert.equal(pair.filter((r) => r.status === 'fulfilled').length, 1, 'tepat satu yang lolos');
    assert.equal(await balanceOf(c.anggota.id), 40000, 'saldo tidak pernah negatif');
    // Sepuluh permintaan 15000 serentak dari saldo 40000: tepat dua lolos (30000), sisa 10000, rantai utuh.
    const burst = await Promise.allSettled(Array.from({ length: 10 }, () => on.withdraw(c.pengurusAuth, c.anggota.id, req(15000))));
    assert.equal(burst.filter((r) => r.status === 'fulfilled').length, 2);
    assert.equal(await balanceOf(c.anggota.id), 10000);
    const rows = await prisma.savingsLedgerEntry.findMany({ where: { membershipId: c.anggota.id }, orderBy: { seq: 'asc' } });
    let running = 0;
    for (const r of rows) {
      running += Number(r.amount);
      assert.equal(Number(r.balanceAfter), running, 'balanceAfter harus sama dengan jumlah berjalan menurut seq');
      assert.ok(running >= 0);
    }
  });

  it('withdraw_requestId_sama_tidak_menggandakan', async () => {
    const c = await setup({ minDeposits: 0, balance: 100000 });
    const r = req(30000);
    const first = await on.withdraw(c.pengurusAuth, c.anggota.id, r);
    const second = await on.withdraw(c.pengurusAuth, c.anggota.id, r);
    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.equal(second.entry.id, first.entry.id);
    assert.equal(await balanceOf(c.anggota.id), 70000);
    // Dua pengiriman BERSAMAAN dengan requestId sama juga hanya menjadi satu baris.
    const r2 = req(10000);
    await Promise.all([on.withdraw(c.pengurusAuth, c.anggota.id, r2), on.withdraw(c.pengurusAuth, c.anggota.id, r2)]);
    assert.equal(await balanceOf(c.anggota.id), 60000);
  });

  it('withdraw_requestId_sama_nominal_beda_ditolak', async () => {
    const c = await setup({ minDeposits: 0, balance: 100000 });
    const id = randomUUID();
    await on.withdraw(c.pengurusAuth, c.anggota.id, req(30000, id));
    await assert.rejects(on.withdraw(c.pengurusAuth, c.anggota.id, req(40000, id)), /nominal berbeda/);
    assert.equal(await balanceOf(c.anggota.id), 70000);
  });

  it('withdraw_requestId_sama_catatan_beda_ditolak', async () => {
    const c = await setup({ minDeposits: 0, balance: 100000 });
    const id = randomUUID();
    await on.withdraw(c.pengurusAuth, c.anggota.id, { ...req(30000, id), note: 'Tarik tunai' });
    await assert.rejects(on.withdraw(c.pengurusAuth, c.anggota.id, { ...req(30000, id), note: 'Catatan lain' }), /catatan berbeda/);
    await assert.rejects(on.withdraw(c.pengurusAuth, c.anggota.id, req(30000, id)), /catatan berbeda/, 'catatan dihilangkan juga konflik');
    const same = await on.withdraw(c.pengurusAuth, c.anggota.id, { ...req(30000, id), note: 'Tarik tunai' });
    assert.equal(same.replayed, true, 'permintaan identik tetap diputar ulang tanpa menggandakan');
    assert.equal(await balanceOf(c.anggota.id), 70000);
  });

  it('withdraw_requestId_berlaku_per_keanggotaan', async () => {
    const a = await setup({ minDeposits: 0, balance: 100000 });
    const b = await setup({ minDeposits: 0, balance: 100000 });
    const id = randomUUID();
    const ra = await on.withdraw(a.pengurusAuth, a.anggota.id, req(30000, id));
    const rb = await on.withdraw(b.pengurusAuth, b.anggota.id, req(50000, id));
    assert.equal(ra.replayed, false);
    assert.equal(rb.replayed, false, 'requestId yang sama pada keanggotaan LAIN adalah penarikan baru, bukan putar ulang atau konflik');
    assert.equal(await balanceOf(a.anggota.id), 70000);
    assert.equal(await balanceOf(b.anggota.id), 50000);
  });

  it('withdraw_menolak_bila_setoran_kurang_dari_N', async () => {
    const c = await setup({ minDeposits: 3, balance: 50000, deposits: 2 });
    await assert.rejects(on.withdraw(c.pengurusAuth, c.anggota.id, req(1000)), /perlu 3 kali setoran/);
    await makeDeposit(prisma, { komunitasId: c.komunitas.id, petugasMembershipId: c.petugas.id, anggotaMembershipId: c.anggota.id });
    await on.withdraw(c.pengurusAuth, c.anggota.id, req(1000));
    // Setoran belum terverifikasi tidak dihitung.
    const d = await setup({ minDeposits: 1, balance: 50000 });
    await makeDeposit(prisma, {
      komunitasId: d.komunitas.id,
      petugasMembershipId: d.petugas.id,
      anggotaMembershipId: d.anggota.id,
      status: 'SUBMITTED'
    });
    await makeDeposit(prisma, {
      komunitasId: d.komunitas.id,
      petugasMembershipId: d.petugas.id,
      anggotaMembershipId: d.anggota.id,
      status: 'REJECTED'
    });
    await assert.rejects(on.withdraw(d.pengurusAuth, d.anggota.id, req(1000)), /perlu 1 kali setoran/);
  });

  it('withdraw_requestId_sama_tetap_diputar_ulang_walau_setoran_berkurang_sesudahnya', async () => {
    const c = await setup({ minDeposits: 1, balance: 50000, deposits: 1 });
    const r = req(5000);
    const first = await on.withdraw(c.pengurusAuth, c.anggota.id, r);
    assert.equal(first.replayed, false);
    await prisma.wasteTransaction.deleteMany({ where: { anggotaMembershipId: c.anggota.id } });
    const again = await on.withdraw(c.pengurusAuth, c.anggota.id, r);
    assert.equal(again.replayed, true, 'permintaan ulang yang sama diputar ulang, bukan ditolak syarat N');
    assert.equal(await balanceOf(c.anggota.id), 45000);
    // Setoran dihapus tidak mengembalikan status: anggota yang sudah menjadi lama tetap bebas menarik.
    const more = await on.withdraw(c.pengurusAuth, c.anggota.id, req(1000));
    assert.equal(more.replayed, false, 'sudah menjadi anggota lama, syarat tidak dihitung lagi');
  });

  it('withdraw_anggota_lama_tanpa_syarat_walau_setoran_nol', async () => {
    const c = await setup({ minDeposits: 12, balance: 50000, deposits: 0 });
    await prisma.komunitasMembership.update({ where: { id: c.anggota.id }, data: { withdrawExempt: true } });
    const r = await on.withdraw(c.pengurusAuth, c.anggota.id, req(1000));
    assert.equal(r.balance, 49000);
    assert.equal((await on.getBalance(c.anggota.id)).withdrawRule.isNewMember, false);
  });

  it('withdraw_anggota_baru_5_setoran_ditolak_dengan_kemajuan', async () => {
    const c = await setup({ minDeposits: 12, balance: 50000, deposits: 5 });
    await assert.rejects(
      on.withdraw(c.pengurusAuth, c.anggota.id, req(1000)),
      /Anggota baru perlu 12 kali setoran terverifikasi sebelum menarik tabungan \(baru 5\)\./
    );
    assert.equal(await balanceOf(c.anggota.id), 50000);
    const rule = (await on.getBalance(c.anggota.id)).withdrawRule;
    assert.deepEqual(rule, { isNewMember: true, verifiedDeposits: 5, minDeposits: 12, eligible: false });
    const row = await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: c.anggota.id } });
    assert.equal(row.withdrawExempt, false, 'penolakan tidak mengubah penanda');
  });

  it('withdraw_anggota_baru_12_setoran_diizinkan_dan_menjadi_lama', async () => {
    const c = await setup({ minDeposits: 12, balance: 50000, deposits: 12 });
    const before = (await on.getBalance(c.anggota.id)).withdrawRule;
    assert.deepEqual(before, { isNewMember: false, verifiedDeposits: 12, minDeposits: 12, eligible: true });
    assert.equal(
      (await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: c.anggota.id } })).withdrawExempt,
      false,
      'membaca tidak menulis'
    );
    const r = await on.withdraw(c.pengurusAuth, c.anggota.id, req(1000));
    assert.equal(r.balance, 49000);
    assert.equal((await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: c.anggota.id } })).withdrawExempt, true);
  });

  it('withdraw_N_nol_berarti_tanpa_syarat', async () => {
    const c = await setup({ minDeposits: 0, balance: 5000, deposits: 0 });
    const r = await on.withdraw(c.pengurusAuth, c.anggota.id, req(5000));
    assert.equal(r.balance, 0);
  });

  it('withdraw_menolak_untuk_diri_sendiri', async () => {
    const c = await setup({ minDeposits: 0, balance: 50000 });
    // Orang yang sama punya keanggotaan ANGGOTA (buku yang ditarik) dan PENGURUS di komunitas yang sama.
    const selfPengurus = await makeMembership(prisma, c.anggotaUser.id, c.komunitas.id, 'PENGURUS');
    const selfAuth = authUser(c.anggotaUser.id, [
      { membershipId: c.anggota.id, komunitasId: c.komunitas.id, role: 'ANGGOTA' },
      { membershipId: selfPengurus.id, komunitasId: c.komunitas.id, role: 'PENGURUS' }
    ]);
    await assert.rejects(
      on.withdraw(selfAuth, c.anggota.id, req(1000)),
      (e: unknown) => e instanceof BadRequestException && /diri sendiri/.test(e.message)
    );
    assert.equal(await balanceOf(c.anggota.id), 50000);
  });

  it('withdraw_hanya_pengurus_komunitas_itu_petugas_anggota_dan_pengurus_lain_403', async () => {
    const c = await setup({ minDeposits: 0, balance: 50000 });
    const lain = await setup({ minDeposits: 0 });
    const anggotaAuth = authUser(c.anggotaUser.id, [{ membershipId: c.anggota.id, komunitasId: c.komunitas.id, role: 'ANGGOTA' }]);
    for (const [nama, who] of [
      ['petugas', c.petugasAuth],
      ['anggota', anggotaAuth],
      ['pengurus komunitas lain', lain.pengurusAuth]
    ] as const) {
      await assert.rejects(
        on.withdraw(who, c.anggota.id, req(1000)),
        (e: unknown) => e instanceof ForbiddenException && e.message === 'Penarikan saldo dicatat oleh Pengurus komunitas',
        nama
      );
    }
    assert.equal(await balanceOf(c.anggota.id), 50000);
    await on.withdraw(c.pengurusAuth, c.anggota.id, req(1000));
    assert.equal(await balanceOf(c.anggota.id), 49000);
  });

  it('withdraw_menghitung_setoran_dari_komunitas_lain', async () => {
    const c = await setup({ minDeposits: 2, balance: 50000 });
    const other = await makeKomunitas(prisma, 7);
    const otherPetugasUser = await makeUser(prisma);
    const otherPetugas = await makeMembership(prisma, otherPetugasUser.id, other.id, 'PETUGAS');
    for (let i = 0; i < 2; i++) {
      await makeDeposit(prisma, { komunitasId: other.id, petugasMembershipId: otherPetugas.id, anggotaMembershipId: c.anggota.id });
    }
    const r = await on.withdraw(c.pengurusAuth, c.anggota.id, req(1000));
    assert.equal(r.replayed, false);
  });

  it('withdraw_tidak_menghitung_setoran_keanggotaan_lain_milik_user_sama', async () => {
    const c = await setup({ minDeposits: 2, balance: 50000 });
    // Orang yang sama punya keanggotaan ANGGOTA kedua di komunitas lain; setoran jatuh ke keanggotaan ITU.
    const other = await makeKomunitas(prisma, 7);
    const second = await makeMembership(prisma, c.anggotaUser.id, other.id, 'ANGGOTA');
    const otherPetugasUser = await makeUser(prisma);
    const otherPetugas = await makeMembership(prisma, otherPetugasUser.id, other.id, 'PETUGAS');
    for (let i = 0; i < 5; i++) {
      await makeDeposit(prisma, { komunitasId: other.id, petugasMembershipId: otherPetugas.id, anggotaMembershipId: second.id });
    }
    await assert.rejects(on.withdraw(c.pengurusAuth, c.anggota.id, req(1000)), /perlu 2 kali setoran/);
  });

  it('withdraw_memakai_N_komunitas_keanggotaan_bukan_lokasi_setoran', async () => {
    const c = await setup({ minDeposits: 2, balance: 50000 }); // N komunitas keanggotaan = 2
    const other = await makeKomunitas(prisma, 10); // N lokasi setoran = 10 (tidak boleh dipakai)
    const otherPetugasUser = await makeUser(prisma);
    const otherPetugas = await makeMembership(prisma, otherPetugasUser.id, other.id, 'PETUGAS');
    for (let i = 0; i < 2; i++) {
      await makeDeposit(prisma, { komunitasId: other.id, petugasMembershipId: otherPetugas.id, anggotaMembershipId: c.anggota.id });
    }
    const r = await on.withdraw(c.pengurusAuth, c.anggota.id, req(1000));
    assert.equal(r.replayed, false, 'N=2 dari komunitas keanggotaan terpenuhi walau lokasi setoran ber-N=10');
  });

  it('withdraw_hanya_pengurus_komunitas_keanggotaan', async () => {
    const c = await setup({ minDeposits: 0, balance: 50000 });
    // anggota lain di komunitas yang sama
    const peerUser = await makeUser(prisma);
    const peer = await makeMembership(prisma, peerUser.id, c.komunitas.id, 'ANGGOTA');
    const peerAuth = authUser(peerUser.id, [{ membershipId: peer.id, komunitasId: c.komunitas.id, role: 'ANGGOTA' }]);
    await assert.rejects(on.withdraw(peerAuth, c.anggota.id, req(1000)), /Penarikan saldo dicatat oleh Pengurus komunitas/);
    // petugas komunitas LAIN
    const other = await makeKomunitas(prisma, 7);
    const foreignUser = await makeUser(prisma);
    const foreign = await makeMembership(prisma, foreignUser.id, other.id, 'PETUGAS');
    const foreignAuth = authUser(foreignUser.id, [{ membershipId: foreign.id, komunitasId: other.id, role: 'PETUGAS' }]);
    await assert.rejects(on.withdraw(foreignAuth, c.anggota.id, req(1000)), /Penarikan saldo dicatat oleh Pengurus komunitas/);
    assert.equal(await balanceOf(c.anggota.id), 50000);
    // pengurus komunitas yang sama boleh
    const pengurusUser = await makeUser(prisma);
    const pengurus = await makeMembership(prisma, pengurusUser.id, c.komunitas.id, 'PENGURUS');
    const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: c.komunitas.id, role: 'PENGURUS' }]);
    const ok = await on.withdraw(pengurusAuth, c.anggota.id, req(1000));
    assert.equal(ok.balance, 49000);
  });

  it('withdraw_ditolak_bila_sakelar_mati', async () => {
    const c = await setup({ minDeposits: 0, balance: 50000 });
    await assert.rejects(off.withdraw(c.petugasAuth, c.anggota.id, req(1000)), /belum diaktifkan/);
    assert.equal(await balanceOf(c.anggota.id), 50000);
  });

  it('withdraw_menolak_saat_saldo_negatif_hasil_koreksi', async () => {
    const c = await setup({ minDeposits: 0, balance: 1000 });
    await prisma.$transaction((tx) =>
      on.appendEntry(tx, { membershipId: c.anggota.id, type: 'KOREKSI', amount: -3000, allowNegativeResult: true })
    );
    assert.equal((await on.getBalance(c.anggota.id)).negative, true);
    await assert.rejects(on.withdraw(c.pengurusAuth, c.anggota.id, req(1)), /Saldo tidak cukup/);
  });
});
