/**
 * Tes akses pengajuan tarik tabungan (createWithdrawalRequest, cancelWithdrawalRequest, daftar pengajuan).
 * Berjalan di rumahpilah_test; sakelar SAVINGS_LEDGER_WRITE hanya dinyalakan lewat fakeConfig di tes ini.
 * Jalankan: pnpm test:savings
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { SavingsService } from './savings.service';
import { authUser, cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from './test-support';

let prisma: PrismaService;
let on: SavingsService;
const membershipIds: string[] = [];

/** Komunitas dengan dua anggota (A dan B), masing-masing bersaldo 100000 dan tanpa syarat setoran. */
async function setup() {
  const komunitas = await makeKomunitas(prisma, 0);
  const a = await makeUser(prisma);
  const aM = await makeMembership(prisma, a.id, komunitas.id, 'ANGGOTA');
  const b = await makeUser(prisma);
  const bM = await makeMembership(prisma, b.id, komunitas.id, 'ANGGOTA');
  membershipIds.push(aM.id, bM.id);
  for (const m of [aM, bM]) {
    await prisma.$transaction((tx) => on.appendEntry(tx, { membershipId: m.id, type: 'SALDO_AWAL', amount: 100000 }));
  }
  const authA = authUser(a.id, [{ membershipId: aM.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]);
  const authB = authUser(b.id, [{ membershipId: bM.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]);
  return { komunitas, aM, bM, authA, authB };
}

const countRequests = (membershipId: string) => prisma.savingsWithdrawalRequest.count({ where: { membershipId } });

describe('Akses pengajuan tarik tabungan', () => {
  before(async () => {
    prisma = await createTestPrisma();
    on = new SavingsService(prisma, fakeConfig({ SAVINGS_LEDGER_WRITE: 'true' }));
  });
  after(async () => {
    // Pengajuan membuat FK Restrict ke keanggotaan: hapus dulu hanya milik keanggotaan buatan tes ini.
    await prisma.savingsWithdrawalRequest.deleteMany({ where: { membershipId: { in: membershipIds } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('a_anggota_tidak_bisa_membuat_pengajuan_untuk_keanggotaan_orang_lain', async () => {
    const c = await setup();
    await assert.rejects(on.createWithdrawalRequest(c.authA, c.bM.id, { amount: 1000 }), ForbiddenException);
    assert.equal(await countRequests(c.bM.id), 0, 'tidak ada baris pengajuan tercipta');
    // pemilik sendiri boleh
    const ok = await on.createWithdrawalRequest(c.authA, c.aM.id, { amount: 1000 });
    assert.equal(ok.status, 'PENDING');
  });

  it('b_anggota_tidak_bisa_membatalkan_pengajuan_milik_orang_lain', async () => {
    const c = await setup();
    const reqB = await on.createWithdrawalRequest(c.authB, c.bM.id, { amount: 2000 });
    await assert.rejects(on.cancelWithdrawalRequest(c.authA, reqB.id), ForbiddenException);
    const row = await prisma.savingsWithdrawalRequest.findUniqueOrThrow({ where: { id: reqB.id } });
    assert.equal(row.status, 'PENDING', 'pengajuan B tetap PENDING');
    await assert.rejects(on.cancelWithdrawalRequest(c.authA, 'tidak-ada-id'), NotFoundException);
  });

  it('c_anggota_bisa_membatalkan_pengajuan_sendiri_yang_pending', async () => {
    const c = await setup();
    const r = await on.createWithdrawalRequest(c.authA, c.aM.id, { amount: 3000 });
    const res = await on.cancelWithdrawalRequest(c.authA, r.id);
    assert.deepEqual(res, { cancelled: true });
    const row = await prisma.savingsWithdrawalRequest.findUniqueOrThrow({ where: { id: r.id } });
    assert.equal(row.status, 'CANCELLED');
    assert.ok(row.processedAt);
    // batal dua kali ditolak (sudah bukan PENDING)
    await assert.rejects(on.cancelWithdrawalRequest(c.authA, r.id), BadRequestException);
  });

  it('c_pengajuan_yang_sudah_diputuskan_tidak_bisa_dibatalkan', async () => {
    const c = await setup();
    for (const status of ['APPROVED', 'REJECTED'] as const) {
      const r = await on.createWithdrawalRequest(c.authA, c.aM.id, { amount: 1000 });
      await prisma.savingsWithdrawalRequest.update({ where: { id: r.id }, data: { status, processedAt: new Date() } });
      await assert.rejects(on.cancelWithdrawalRequest(c.authA, r.id), BadRequestException, `status ${status} tidak boleh dibatalkan`);
      const row = await prisma.savingsWithdrawalRequest.findUniqueOrThrow({ where: { id: r.id } });
      assert.equal(row.status, status, 'status tidak berubah');
    }
  });

  it('d_anggota_tidak_bisa_melihat_daftar_pengajuan_keanggotaan_orang_lain', async () => {
    const c = await setup();
    await on.createWithdrawalRequest(c.authB, c.bM.id, { amount: 4000 });
    // Pengendali memanggil assertAccess lebih dulu; kita uji gerbang itu.
    await assert.rejects(on.assertAccess(c.authA, c.bM.id), ForbiddenException);
    // pemilik sendiri lolos dan melihat daftarnya
    await on.assertAccess(c.authB, c.bM.id);
    const own = await on.listMemberWithdrawalRequests(c.bM.id);
    assert.equal(own.length, 1);
    // anggota di komunitas lain juga ditolak
    const other = await setup();
    await assert.rejects(on.assertAccess(other.authA, c.bM.id), ForbiddenException);
  });
});
