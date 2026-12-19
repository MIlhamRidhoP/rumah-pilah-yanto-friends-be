/**
 * Tes pratinjau dampak koreksi dan hapus setoran (hanya membaca). Berjalan di rumahpilah_test; data dibuat dan dibersihkan sendiri.
 * Jalankan: pnpm run test:pratinjau (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { depositPoints, PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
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
} from '../savings/test-support';
import {
  MSG_HAPUS_POIN_MINUS,
  MSG_HAPUS_SALDO_MINUS,
  MSG_KOREKSI_POIN_MINUS,
  MSG_KOREKSI_SALDO_MINUS,
  MSG_SUDAH_DIBAYAR_HAPUS,
  MSG_SUDAH_DISELESAIKAN
} from './koreksi-pesan';

let prisma: PrismaService;
let on: ReturnType<typeof buildWasteService>; // ledger rupiah menyala (env proses tes)
let off: ReturnType<typeof buildWasteService>;
let pointsWallet: PointsWalletService;
const adminUserIds: string[] = [];

async function scenario(kecamatan?: string) {
  const komunitas = await makeKomunitas(prisma, 0);
  if (kecamatan) await prisma.komunitas.update({ where: { id: komunitas.id }, data: { kecamatan } });
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const lainUser = await makeUser(prisma);
  const lain = await makeMembership(prisma, lainUser.id, komunitas.id, 'ANGGOTA');
  const itemA = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 14300 });
  const itemB = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 9900 });
  const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
  const anggotaAuth = authUser(anggotaUser.id, [{ membershipId: anggota.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]);
  const lainAuth = authUser(lainUser.id, [{ membershipId: lain.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]);
  const deposit = (qty: number, status: 'SUBMITTED' | 'VERIFIED' = 'SUBMITTED', item = itemA, price = 14300) =>
    makeDepositWithLines(prisma, {
      komunitasId: komunitas.id,
      petugasMembershipId: petugas.id,
      anggotaMembershipId: anggota.id,
      status,
      lines: [{ catalogItemId: item.id, qty, unitPrice: price }]
    });
  return { komunitas, anggota, itemA, itemB, pengurusAuth, petugasAuth, anggotaAuth, lainAuth, deposit };
}
type S = Awaited<ReturnType<typeof scenario>>;

const dto = (itemId: string, qty: number, unitPrice: number) => ({
  totalWeightKg: qty,
  lines: [{ catalogItemId: itemId, material: 'Bahan uji', wasteType: 'PLASTIK' as const, qty, uom: 'KG' as const, unitPrice }]
});
const savingsRows = (m: string) => prisma.savingsLedgerEntry.findMany({ where: { membershipId: m }, orderBy: { seq: 'asc' } });
const pointRows = (m: string) => prisma.pointsLedgerEntry.findMany({ where: { membershipId: m }, orderBy: { createdAt: 'asc' } });
const rules = () => new PointRulesService(prisma).get();
const lastSaving = async (m: string) => Number((await savingsRows(m)).at(-1)?.balanceAfter ?? 0);
const lastPoints = async (m: string) => (await pointRows(m)).at(-1)?.balanceAfter ?? 0;

async function verified(s: S, svc: typeof on, qty = 2) {
  const d = await s.deposit(qty);
  await svc.service.updateStatus(d.id, 'VERIFIED', s.pengurusAuth);
  await svc.settle();
  return d;
}
async function withdraw(s: S, amount: number) {
  // Keputusan 2a: uang keluar dicatat Pengurus komunitas itu; buat Pengurus uji bila skenario belum punya.
  let pengurus = await prisma.komunitasMembership.findFirst({ where: { komunitasId: s.komunitas.id, role: 'PENGURUS' } });
  if (!pengurus) pengurus = await makeMembership(prisma, (await makeUser(prisma)).id, s.komunitas.id, 'PENGURUS');
  const auth = authUser(pengurus.userId, [{ membershipId: pengurus.id, komunitasId: s.komunitas.id, role: 'PENGURUS' }]);
  await on.savings.withdraw(auth, s.anggota.id, { amount, requestId: `uji-${Math.random()}` });
}
async function makeAdmin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope: string | null) {
  const u = await makeUser(prisma);
  adminUserIds.push(u.id);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, ...(regionScope ? { regionScope } : {}) } });
  return authUser(u.id, [], role);
}
/** Hitungan baris yang tidak boleh berubah oleh pratinjau. */
async function counts(s: S) {
  return {
    savings: (await savingsRows(s.anggota.id)).length,
    points: (await pointRows(s.anggota.id)).length,
    audit: await prisma.auditLog.count(),
    tx: await prisma.wasteTransaction.count({ where: { komunitasId: s.komunitas.id, deletedAt: null } })
  };
}

describe('Pratinjau koreksi', () => {
  before(async () => {
    prisma = await createTestPrisma();
    on = buildWasteService(prisma, { ledgerWrite: true });
    off = buildWasteService(prisma, { ledgerWrite: false });
    pointsWallet = new PointsWalletService(prisma);
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.user.deleteMany({ where: { id: { in: adminUserIds } } });
    await prisma.$disconnect();
  });

  it('koreksi_turun_sama_dengan_hasil_nyata_dan_tidak_menulis', async () => {
    const s = await scenario();
    const d = await verified(s, on); // 2 kg, 28600
    await withdraw(s, 10000); // saldo 18600
    const body = dto(s.itemB.id, 2, 9900);
    const c0 = await counts(s);
    const pv = await on.service.previewCorrection(d.id, body, s.pengurusAuth);
    assert.deepEqual(await counts(s), c0, 'pratinjau tidak menulis ledger/poin/AuditLog');
    assert.equal(pv.wouldBeRejected, null);
    assert.equal(pv.before.totalValue, 28600);
    assert.equal(pv.after.totalValue, 19800);
    assert.equal(pv.delta.totalValue, -8800);
    assert.equal(pv.savings.enabled, true);
    assert.equal(pv.savings.balanceBefore, 18600);

    const poinSebelum = await lastPoints(s.anggota.id);
    const nyata = await on.service.correctByStaff(d.id, body, s.pengurusAuth);
    assert.equal(pv.savings.balanceAfter, await lastSaving(s.anggota.id));
    assert.equal(pv.pointsBalance.before, poinSebelum);
    assert.equal(pv.pointsBalance.after, await lastPoints(s.anggota.id));
    assert.equal(pv.after.points, nyata.pointsAwarded);
    assert.equal(pv.after.totalValue, Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } })).totalValue));
    assert.equal(pv.after.totalWeightKg, Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } })).totalWeightKg));
  });

  it('koreksi_naik_sama_dengan_hasil_nyata_poin_dan_rupiah', async () => {
    const s = await scenario();
    const d = await verified(s, on);
    const body = dto(s.itemA.id, 3, 14300);
    const pv = await on.service.previewCorrection(d.id, body, s.pengurusAuth);
    assert.equal(pv.wouldBeRejected, null);
    assert.equal(pv.delta.totalValue, 14300);
    assert.ok(pv.delta.points > 0);
    assert.equal(pv.after.points, depositPoints(3, await rules()));
    await on.service.correctByStaff(d.id, body, s.pengurusAuth);
    assert.equal(pv.savings.balanceAfter, await lastSaving(s.anggota.id));
    assert.equal(pv.pointsBalance.after, await lastPoints(s.anggota.id));
  });

  it('wouldBeRejected_SALDO_MINUS_tepat_ketika_koreksi_nyata_ditolak', async () => {
    const s = await scenario();
    const d = await verified(s, on);
    await withdraw(s, 20000); // saldo 8600
    const body = dto(s.itemB.id, 2, 9900); // -8800 => -200
    const c0 = await counts(s);
    const pv = await on.service.previewCorrection(d.id, body, s.pengurusAuth);
    assert.deepEqual(await counts(s), c0);
    assert.deepEqual(pv.wouldBeRejected, { reason: 'SALDO_MINUS', message: MSG_KOREKSI_SALDO_MINUS });
    assert.equal(pv.savings.balanceAfter, -200);
    await assert.rejects(on.service.correctByStaff(d.id, body, s.pengurusAuth), (e: Error) => e.message === pv.wouldBeRejected?.message);
    // Koreksi yang tidak minus: pratinjau bersih dan koreksi nyata lolos.
    const ok = dto(s.itemB.id, 3, 9900); // 29700 vs 28600 => naik
    assert.equal((await on.service.previewCorrection(d.id, ok, s.pengurusAuth)).wouldBeRejected, null);
    await on.service.correctByStaff(d.id, ok, s.pengurusAuth);
  });

  it('rupiah_tidak_diperiksa_bila_SAVINGS_LEDGER_WRITE_mati_dan_saldo_null', async () => {
    const s = await scenario();
    const d = await verified(s, off);
    const pv = await off.service.previewCorrection(d.id, dto(s.itemB.id, 2, 9900), s.pengurusAuth);
    assert.deepEqual(pv.savings, { enabled: false, balanceBefore: null, balanceAfter: null });
    assert.equal(pv.wouldBeRejected, null);
  });

  it('wouldBeRejected_POIN_MINUS_tepat_ketika_koreksi_nyata_ditolak', async () => {
    const s = await scenario();
    const r = await rules();
    const d = await verified(s, off);
    await pointsWallet.deductPoints(s.anggota.id, depositPoints(2, r), 'uji tukar poin');
    const body = dto(s.itemA.id, 1, 14300);
    const c0 = await counts(s);
    const pv = await off.service.previewCorrection(d.id, body, s.pengurusAuth);
    assert.deepEqual(await counts(s), c0);
    assert.deepEqual(pv.wouldBeRejected, { reason: 'POIN_MINUS', message: MSG_KOREKSI_POIN_MINUS });
    assert.ok((pv.pointsBalance.after ?? 0) < 0);
    await assert.rejects(off.service.correctByStaff(d.id, body, s.pengurusAuth), (e: Error) => e.message === pv.wouldBeRejected?.message);
    // Koreksi naik tidak ditolak.
    assert.equal((await off.service.previewCorrection(d.id, dto(s.itemA.id, 3, 14300), s.pengurusAuth)).wouldBeRejected, null);
  });

  it('SUBMITTED_tanpa_dampak_ledger_dan_poin', async () => {
    const s = await scenario();
    const d = await s.deposit(2);
    const c0 = await counts(s);
    const pv = await on.service.previewCorrection(d.id, dto(s.itemB.id, 3, 9900), s.petugasAuth);
    assert.deepEqual(await counts(s), c0);
    assert.equal(pv.before.points, 0);
    assert.equal(pv.after.points, 0);
    assert.equal(pv.delta.points, 0);
    assert.equal(pv.savings.balanceBefore, null);
    assert.equal(pv.savings.balanceAfter, null);
    assert.deepEqual(pv.pointsBalance, { before: null, after: null });
    assert.equal(pv.wouldBeRejected, null);
    assert.equal(pv.after.totalValue, 29700);
    assert.equal(pv.after.totalWeightKg, 3);
  });

  it('hak_akses_sama_dengan_koreksi_nyata', async () => {
    const s = await scenario('Antapani');
    const sub = await s.deposit(2);
    const ver = await s.deposit(2, 'VERIFIED');
    const body = dto(s.itemB.id, 2, 9900);
    // anggota lain / pemilik setoran (bukan staf)
    await assert.rejects(off.service.previewCorrection(sub.id, body, s.lainAuth), ForbiddenException);
    await assert.rejects(off.service.previewCorrection(sub.id, body, s.anggotaAuth), ForbiddenException);
    // petugas boleh untuk SUBMITTED, ditolak untuk VERIFIED
    await off.service.previewCorrection(sub.id, body, s.petugasAuth);
    await assert.rejects(off.service.previewCorrection(ver.id, body, s.petugasAuth), ForbiddenException);
    await off.service.previewCorrection(ver.id, body, s.pengurusAuth);
    // Admin Wilayah
    const antapani = await makeAdmin('REGIONAL_ADMIN', 'Antapani');
    const coblong = await makeAdmin('REGIONAL_ADMIN', 'Coblong');
    const tanpaScope = await makeAdmin('REGIONAL_ADMIN', null);
    await off.service.previewCorrection(sub.id, body, antapani);
    await assert.rejects(
      off.service.previewCorrection(sub.id, body, coblong),
      (e: unknown) => e instanceof ForbiddenException && /wilayah tugasnya/.test(e.message)
    );
    await assert.rejects(
      off.service.previewCorrection(sub.id, body, tanpaScope),
      (e: unknown) => e instanceof ForbiddenException && /belum memiliki wilayah tugas/.test(e.message)
    );
  });
});

describe('Pratinjau hapus', () => {
  before(async () => {
    prisma = prisma ?? (await createTestPrisma());
    on = on ?? buildWasteService(prisma, { ledgerWrite: true });
    off = off ?? buildWasteService(prisma, { ledgerWrite: false });
    pointsWallet = pointsWallet ?? new PointsWalletService(prisma);
  });

  it('hapus_VERIFIED_sama_dengan_hasil_nyata_dan_tidak_menulis', async () => {
    const s = await scenario();
    const d = await verified(s, on);
    const c0 = await counts(s);
    const pv = await on.service.previewDelete(d.id, s.pengurusAuth);
    assert.deepEqual(await counts(s), c0);
    assert.equal(pv.status, 'VERIFIED');
    assert.equal(pv.totalValue, 28600);
    assert.ok(pv.points > 0);
    assert.equal(pv.wouldBeRejected, null);
    assert.deepEqual(pv.blockers, []);
    assert.equal(pv.savings.balanceBefore, 28600);
    assert.equal(pv.savings.balanceAfter, 0);
    await on.service.remove(d.id, s.pengurusAuth);
    assert.equal(pv.savings.balanceAfter, await lastSaving(s.anggota.id));
    assert.equal(pv.pointsBalance.after, await lastPoints(s.anggota.id));
  });

  it('hapus_wouldBeRejected_SALDO_MINUS_dan_POIN_MINUS_sama_dengan_hapus_nyata', async () => {
    const s = await scenario();
    const d = await verified(s, on);
    await withdraw(s, 20000);
    const pv = await on.service.previewDelete(d.id, s.pengurusAuth);
    assert.deepEqual(pv.wouldBeRejected, { reason: 'SALDO_MINUS', message: MSG_HAPUS_SALDO_MINUS });
    await assert.rejects(on.service.remove(d.id, s.pengurusAuth), (e: Error) => e.message === pv.wouldBeRejected?.message);

    const s2 = await scenario();
    const d2 = await verified(s2, off);
    await pointsWallet.deductPoints(s2.anggota.id, depositPoints(2, await rules()), 'uji tukar poin');
    const pv2 = await off.service.previewDelete(d2.id, s2.pengurusAuth);
    assert.deepEqual(pv2.wouldBeRejected, { reason: 'POIN_MINUS', message: MSG_HAPUS_POIN_MINUS });
    await assert.rejects(off.service.remove(d2.id, s2.pengurusAuth), (e: Error) => e.message === pv2.wouldBeRejected?.message);
  });

  it('blockers_SUDAH_DIBAYAR_dan_SUDAH_DISELESAIKAN_dengan_pesan_BE', async () => {
    const s = await scenario();
    const d = await s.deposit(2, 'VERIFIED');
    await prisma.wasteTransaction.update({ where: { id: d.id }, data: { cashPaidAt: new Date(), cashPaidAmount: 28600 } });
    const pv = await off.service.previewDelete(d.id, s.pengurusAuth);
    assert.deepEqual(pv.blockers, [{ code: 'SUDAH_DIBAYAR', message: MSG_SUDAH_DIBAYAR_HAPUS }]);
    await assert.rejects(off.service.remove(d.id, s.pengurusAuth), (e: Error) => e.message === MSG_SUDAH_DIBAYAR_HAPUS);

    const d2 = await s.deposit(2, 'VERIFIED');
    const settlement = await prisma.cashSettlement.create({
      data: { komunitasId: s.komunitas.id, createdById: s.pengurusAuth.id, totalReceived: 1000, status: 'CONFIRMED' }
    });
    try {
      await prisma.cashSettlementItem.create({
        data: { settlementId: settlement.id, transactionId: d2.id, suggestedAmount: 1000, finalAmount: 1000 }
      });
      const pv2 = await off.service.previewDelete(d2.id, s.pengurusAuth);
      assert.deepEqual(pv2.blockers, [{ code: 'SUDAH_DISELESAIKAN', message: MSG_SUDAH_DISELESAIKAN }]);
      await assert.rejects(off.service.remove(d2.id, s.pengurusAuth), (e: Error) => e.message === MSG_SUDAH_DISELESAIKAN);
    } finally {
      await prisma.cashSettlement.delete({ where: { id: settlement.id } }); // item ikut terhapus (cascade)
    }
  });

  it('hak_akses_sama_dengan_hapus_nyata', async () => {
    const s = await scenario('Antapani');
    const sub = await s.deposit(2);
    const ver = await s.deposit(2, 'VERIFIED');
    await assert.rejects(off.service.previewDelete(sub.id, s.lainAuth), ForbiddenException);
    await assert.rejects(off.service.previewDelete(ver.id, s.petugasAuth), ForbiddenException);
    await off.service.previewDelete(sub.id, s.petugasAuth);
    const coblong = await makeAdmin('REGIONAL_ADMIN', 'Coblong');
    const tanpaScope = await makeAdmin('REGIONAL_ADMIN', null);
    await assert.rejects(
      off.service.previewDelete(sub.id, coblong),
      (e: unknown) => e instanceof ForbiddenException && /wilayah tugasnya/.test(e.message)
    );
    await assert.rejects(
      off.service.previewDelete(sub.id, tanpaScope),
      (e: unknown) => e instanceof ForbiddenException && /belum memiliki wilayah tugas/.test(e.message)
    );
  });

  it('anggota_membatalkan_laporan_sendiri_boleh_tanpa_dampak', async () => {
    const s = await scenario();
    const d = await s.deposit(2);
    await prisma.wasteTransaction.update({ where: { id: d.id }, data: { selfReported: true } });
    const c0 = await counts(s);
    const pv = await off.service.previewDelete(d.id, s.anggotaAuth);
    assert.deepEqual(await counts(s), c0);
    assert.equal(pv.status, 'SUBMITTED');
    assert.equal(pv.points, 0);
    assert.deepEqual(pv.blockers, []);
    assert.equal(pv.wouldBeRejected, null);
  });
});
