/**
 * Tes Task 2 (PR 2): rantai saldo ledger rupiah, urutan menurut seq, dan sakelar. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:savings
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../prisma/prisma.service';
import { isSavingsLedgerWriteEnabled } from './savings-flag';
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
let service: SavingsService;

async function newMembership() {
  const komunitas = await makeKomunitas(prisma);
  const user = await makeUser(prisma);
  return makeMembership(prisma, user.id, komunitas.id, 'ANGGOTA');
}

describe('SavingsService (Task 2)', () => {
  before(async () => {
    prisma = await createTestPrisma();
    service = new SavingsService(prisma, fakeConfig({ SAVINGS_LEDGER_WRITE: 'true' }));
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('appendEntry_menjaga_rantai_saldo', async () => {
    const m = await newMembership();
    const a = await prisma.$transaction((tx) => service.appendEntry(tx, { membershipId: m.id, type: 'SETORAN', amount: 30000 }));
    const b = await prisma.$transaction((tx) => service.appendEntry(tx, { membershipId: m.id, type: 'SETORAN', amount: 20000 }));
    assert.equal(Number(a.balanceAfter), 30000);
    assert.equal(Number(b.balanceAfter), 50000);
    assert.ok(b.seq > a.seq, 'seq harus menaik');
  });

  it('appendEntry_rantai_benar_walau_createdAt_dan_occurredAt_sama', async () => {
    const m = await newMembership();
    const occurredAt = new Date('2026-11-01T00:00:00.000Z');
    const [a, b] = await prisma.$transaction(async (tx) => {
      const first = await service.appendEntry(tx, { membershipId: m.id, type: 'SETORAN', amount: 30000, occurredAt });
      const second = await service.appendEntry(tx, { membershipId: m.id, type: 'SETORAN', amount: 20000, occurredAt });
      return [first, second] as const;
    });
    assert.equal(Number(a.balanceAfter), 30000);
    assert.equal(Number(b.balanceAfter), 50000);
    // Samakan createdAt kedua baris (hanya di DB uji) agar urutan waktu tak bisa menentukan apa pun.
    await prisma.$executeRaw`UPDATE savings_ledger_entries SET "createdAt" = ${occurredAt}, "occurredAt" = ${occurredAt} WHERE "membershipId" = ${m.id}`;
    const c = await prisma.$transaction((tx) => service.appendEntry(tx, { membershipId: m.id, type: 'SETORAN', amount: 5000, occurredAt }));
    assert.equal(Number(c.balanceAfter), 55000, 'baris ketiga harus mengikuti baris ber-seq terbesar (50000) walau waktu semua sama');
  });

  it('appendEntry_membaca_baris_terakhir_menurut_seq_bukan_createdAt', async () => {
    const m = await newMembership();
    // Baris A (seq lebih kecil) berstempel BARU, baris B (seq lebih besar) berstempel LAMA. Menurut createdAt, A "terakhir"; menurut seq, B.
    await prisma.savingsLedgerEntry.create({
      data: { membershipId: m.id, type: 'SALDO_AWAL', amount: 50, balanceAfter: 50, createdAt: new Date() }
    });
    await prisma.savingsLedgerEntry.create({
      data: { membershipId: m.id, type: 'SALDO_AWAL', amount: 50, balanceAfter: 100, createdAt: new Date('2020-01-01T00:00:00.000Z') }
    });
    const next = await prisma.$transaction((tx) => service.appendEntry(tx, { membershipId: m.id, type: 'SETORAN', amount: 10 }));
    assert.equal(Number(next.balanceAfter), 110, 'harus dihitung dari baris ber-seq terbesar (100), bukan dari createdAt terbaru (50)');
  });

  it('getLedger_diurutkan_menurut_seq_menurun', async () => {
    const m = await newMembership();
    for (const [i, amount] of [10, 20, 30].entries()) {
      // occurredAt sengaja tidak berurutan
      await prisma.$transaction((tx) =>
        service.appendEntry(tx, { membershipId: m.id, type: 'SETORAN', amount, occurredAt: new Date(2026, 0, 10 - i * 3) })
      );
    }
    const page = await service.getLedger(m.id, 1, 10);
    assert.deepEqual(
      page.items.map((e) => e.amount),
      [30, 20, 10]
    );
    const seqs = page.items.map((e) => BigInt(e.seq));
    assert.ok(seqs[0] > seqs[1] && seqs[1] > seqs[2], 'urutan harus seq menurun');
    assert.equal(page.total, 3);
  });

  it('appendEntry_menolak_saldo_negatif_kecuali_diizinkan', async () => {
    const m = await newMembership();
    await prisma.$transaction((tx) => service.appendEntry(tx, { membershipId: m.id, type: 'SETORAN', amount: 1000 }));
    await assert.rejects(
      prisma.$transaction((tx) => service.appendEntry(tx, { membershipId: m.id, type: 'PENARIKAN', amount: -5000 })),
      /Saldo tidak cukup/
    );
    const ok = await prisma.$transaction((tx) =>
      service.appendEntry(tx, { membershipId: m.id, type: 'KOREKSI', amount: -5000, allowNegativeResult: true })
    );
    assert.equal(Number(ok.balanceAfter), -4000);
  });

  it('getBalance_memuat_jumlah_setoran_terverifikasi_dan_syarat_komunitas', async () => {
    const komunitas = await makeKomunitas(prisma, 5);
    const user = await makeUser(prisma);
    const m = await makeMembership(prisma, user.id, komunitas.id, 'ANGGOTA');
    const petugasUser = await makeUser(prisma);
    const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
    await makeDeposit(prisma, { komunitasId: komunitas.id, petugasMembershipId: petugas.id, anggotaMembershipId: m.id });
    await makeDeposit(prisma, { komunitasId: komunitas.id, petugasMembershipId: petugas.id, anggotaMembershipId: m.id });
    await makeDeposit(prisma, {
      komunitasId: komunitas.id,
      petugasMembershipId: petugas.id,
      anggotaMembershipId: m.id,
      status: 'SUBMITTED'
    });
    const b = await service.getBalance(m.id);
    assert.equal(b.verifiedDepositCount, 2, 'setoran menunggu tidak dihitung');
    assert.equal(b.withdrawMinDeposits, 5);
    assert.equal(b.balance, 0);
  });

  it('assertAccess_pemilik_petugas_pengurus_komunitas_boleh_lainnya_ditolak', async () => {
    const komunitas = await makeKomunitas(prisma);
    const other = await makeKomunitas(prisma);
    const owner = await makeUser(prisma);
    const m = await makeMembership(prisma, owner.id, komunitas.id, 'ANGGOTA');
    const as = async (role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS', komunitasId: string) => {
      const u = await makeUser(prisma);
      const mm = await makeMembership(prisma, u.id, komunitasId, role);
      return authUser(u.id, [{ membershipId: mm.id, komunitasId, role }]);
    };
    await service.assertAccess(authUser(owner.id, [{ membershipId: m.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]), m.id);
    await service.assertAccess(await as('PETUGAS', komunitas.id), m.id);
    await service.assertAccess(await as('PENGURUS', komunitas.id), m.id);
    await assert.rejects(service.assertAccess(await as('ANGGOTA', komunitas.id), m.id), /tidak memiliki akses/);
    await assert.rejects(service.assertAccess(await as('PENGURUS', other.id), m.id), /tidak memiliki akses/);
    await assert.rejects(service.assertAccess(await as('PETUGAS', other.id), m.id), /tidak memiliki akses/);
  });

  it('sakelar_tidak_diatur_berarti_mati', () => {
    assert.equal(isSavingsLedgerWriteEnabled(fakeConfig({})), false);
    assert.equal(isSavingsLedgerWriteEnabled(fakeConfig({ SAVINGS_LEDGER_WRITE: '' })), false);
    for (const v of ['TRUE', '1', 'yes', 'on', 'false', ' true']) {
      assert.equal(isSavingsLedgerWriteEnabled(fakeConfig({ SAVINGS_LEDGER_WRITE: v })), false, `nilai "${v}" harus tetap mati`);
    }
    assert.equal(isSavingsLedgerWriteEnabled(fakeConfig({ SAVINGS_LEDGER_WRITE: 'true' })), true);
  });
});
