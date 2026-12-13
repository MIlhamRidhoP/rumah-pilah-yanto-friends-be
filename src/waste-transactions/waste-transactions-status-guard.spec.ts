/**
 * Tes Task 4a (PR 2, K9): penjaga status updateStatus. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:savings
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeDeposit,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';

let prisma: PrismaService;
let waste: ReturnType<typeof buildWasteService>;

async function scenario() {
  const komunitas = await makeKomunitas(prisma);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const deposit = await makeDeposit(prisma, {
    komunitasId: komunitas.id,
    petugasMembershipId: petugas.id,
    anggotaMembershipId: anggota.id,
    status: 'SUBMITTED'
  });
  const verifier = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  return { komunitas, anggota, deposit, verifier };
}

const earnRows = (transactionId: string) => prisma.pointsLedgerEntry.findMany({ where: { transactionId, type: 'EARN' } });
const statusOf = async (id: string) => (await prisma.wasteTransaction.findUniqueOrThrow({ where: { id } })).status;

describe('WasteTransactionsService.updateStatus (Task 4a, K9)', () => {
  before(async () => {
    prisma = await createTestPrisma();
    waste = buildWasteService(prisma);
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('verified_kedua_kali_ditolak_dan_poin_tidak_ganda', async () => {
    const s = await scenario();
    await waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier);
    await waste.settle();
    await assert.rejects(waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier), /sudah diverifikasi/);
    await waste.settle();
    assert.equal((await earnRows(s.deposit.id)).length, 1);
  });

  it('verified_ke_rejected_ditolak', async () => {
    const s = await scenario();
    await waste.service.updateStatus(s.deposit.id, 'VERIFIED', s.verifier);
    await waste.settle();
    await assert.rejects(waste.service.updateStatus(s.deposit.id, 'REJECTED', s.verifier, 'salah catat'), /gunakan koreksi atau hapus/);
    assert.equal(await statusOf(s.deposit.id), 'VERIFIED');
  });

  it('submitted_ke_verified_dan_submitted_ke_rejected_tetap_berhasil', async () => {
    const a = await scenario();
    const ok = await waste.service.updateStatus(a.deposit.id, 'VERIFIED', a.verifier);
    await waste.settle();
    assert.equal(ok.status, 'VERIFIED');
    assert.equal((await earnRows(a.deposit.id)).length, 1);
    const b = await scenario();
    const rej = await waste.service.updateStatus(b.deposit.id, 'REJECTED', b.verifier, 'foto tidak jelas');
    assert.equal(rej.status, 'REJECTED');
    assert.equal((await earnRows(b.deposit.id)).length, 0);
    // Setoran yang sudah ditolak tidak bisa diverifikasi atau ditolak lagi lewat jalur status.
    await assert.rejects(waste.service.updateStatus(b.deposit.id, 'VERIFIED', b.verifier), /Hanya setoran yang menunggu verifikasi/);
    assert.equal(await statusOf(b.deposit.id), 'REJECTED');
  });
});
