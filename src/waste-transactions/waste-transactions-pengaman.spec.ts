/**
 * Tes pengaman: (A) saldo rupiah dan poin tidak boleh minus pada KOREKSI dan HAPUS setoran, (B) Admin Wilayah dibatasi
 * wilayahnya untuk setoran, saldo, dan poin. Berjalan di rumahpilah_test; data dibuat dan dibersihkan sendiri.
 * Jalankan: pnpm run test:pengaman (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { depositPoints, PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import { SavingsService } from '../savings/savings.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  fakeConfig,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';

let prisma: PrismaService;
let on: ReturnType<typeof buildWasteService>; // ledger rupiah menyala (env proses tes, bukan .env)
let off: ReturnType<typeof buildWasteService>;
let pointsWallet: PointsWalletService;
const adminUserIds: string[] = [];

const MSG_KOREKSI_RP = 'Koreksi ditolak: saldo tabungan anggota akan menjadi minus. Saldo tidak boleh minus.';
const MSG_HAPUS_RP = 'Hapus ditolak: saldo tabungan anggota akan menjadi minus. Saldo tidak boleh minus.';
const MSG_KOREKSI_POIN = 'Koreksi ditolak: saldo poin anggota akan menjadi minus. Poin tidak boleh minus.';
const MSG_HAPUS_POIN = 'Hapus ditolak: saldo poin anggota akan menjadi minus. Poin tidak boleh minus.';

async function scenario(kecamatan?: string) {
  const komunitas = await makeKomunitas(prisma, 0);
  if (kecamatan) await prisma.komunitas.update({ where: { id: komunitas.id }, data: { kecamatan } });
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const itemA = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 14300 });
  const itemB = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 9900 });
  const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  const deposit = (qty: number, status: 'SUBMITTED' | 'VERIFIED' = 'SUBMITTED', item = itemA, price = 14300) =>
    makeDepositWithLines(prisma, {
      komunitasId: komunitas.id,
      petugasMembershipId: petugas.id,
      anggotaMembershipId: anggota.id,
      status,
      lines: [{ catalogItemId: item.id, qty, unitPrice: price }]
    });
  return { komunitas, anggota, anggotaUser, itemA, itemB, pengurusAuth, deposit };
}
type S = Awaited<ReturnType<typeof scenario>>;

const dto = (itemId: string, qty: number, unitPrice: number) => ({
  totalWeightKg: qty,
  lines: [{ catalogItemId: itemId, material: 'Bahan uji', wasteType: 'PLASTIK' as const, qty, uom: 'KG' as const, unitPrice }]
});
const savingsRows = (membershipId: string) => prisma.savingsLedgerEntry.findMany({ where: { membershipId }, orderBy: { seq: 'asc' } });
const pointRows = (membershipId: string) => prisma.pointsLedgerEntry.findMany({ where: { membershipId }, orderBy: { createdAt: 'asc' } });
const stored = (id: string) => prisma.wasteTransaction.findUniqueOrThrow({ where: { id }, include: { lines: true } });
const rules = () => new PointRulesService(prisma).get();
const message = (text: string) => (e: unknown) => e instanceof Error && e.message === text;

/** Setoran VERIFIED lewat verifikasi nyata (menulis SETORAN rupiah bila `svc` = on, dan poin). */
async function verified(s: S, svc: typeof on, qty = 2) {
  const d = await s.deposit(qty);
  await svc.service.updateStatus(d.id, 'VERIFIED', s.pengurusAuth);
  await svc.settle();
  return d;
}

async function makeAdmin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope: string | null) {
  const u = await makeUser(prisma);
  adminUserIds.push(u.id);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, ...(regionScope ? { regionScope } : {}) } });
  return authUser(u.id, [], role);
}

describe('Pengaman: saldo rupiah tidak boleh minus', () => {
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

  async function withdraw(s: S, amount: number) {
    // Keputusan 2a: uang keluar dicatat Pengurus komunitas itu; buat Pengurus uji bila skenario belum punya.
    let pengurus = await prisma.komunitasMembership.findFirst({ where: { komunitasId: s.komunitas.id, role: 'PENGURUS' } });
    if (!pengurus) pengurus = await makeMembership(prisma, (await makeUser(prisma)).id, s.komunitas.id, 'PENGURUS');
    const auth = authUser(pengurus.userId, [{ membershipId: pengurus.id, komunitasId: s.komunitas.id, role: 'PENGURUS' }]);
    await on.savings.withdraw(auth, s.anggota.id, { amount, requestId: `uji-${Math.random()}` });
  }

  it('koreksi_turun_yang_membuat_saldo_minus_ditolak_tanpa_perubahan', async () => {
    const s = await scenario();
    const d = await verified(s, on); // SETORAN 28600
    await withdraw(s, 20000); // saldo 8600
    const rowsBefore = (await savingsRows(s.anggota.id)).length;
    const pointsBefore = (await pointRows(s.anggota.id)).length;
    await assert.rejects(on.service.correctByStaff(d.id, dto(s.itemB.id, 2, 9900), s.pengurusAuth), message(MSG_KOREKSI_RP)); // -8800 => -200
    assert.equal((await savingsRows(s.anggota.id)).length, rowsBefore, 'ledger rupiah tidak berubah');
    assert.equal((await pointRows(s.anggota.id)).length, pointsBefore, 'ledger poin tidak berubah');
    const row = await stored(d.id);
    assert.equal(row.lines[0].catalogItemId, s.itemA.id, 'baris setoran tidak berubah');
    assert.equal(Number(row.totalValue), 28600);
    assert.equal(row.metadata && (row.metadata as Record<string, unknown>).correction, undefined, 'tanpa jejak koreksi');
  });

  it('koreksi_turun_yang_tidak_membuat_minus_lolos', async () => {
    const s = await scenario();
    const d = await verified(s, on);
    await withdraw(s, 10000); // saldo 18600
    await on.service.correctByStaff(d.id, dto(s.itemB.id, 2, 9900), s.pengurusAuth); // -8800 => 9800
    const rows = await savingsRows(s.anggota.id);
    assert.equal(Number(rows[rows.length - 1].balanceAfter), 9800);
    assert.equal(rows[rows.length - 1].type, 'KOREKSI');
  });

  it('koreksi_naik_saat_saldo_sudah_minus_lolos', async () => {
    const s = await scenario();
    const d = await verified(s, on); // 28600
    // Saldo minus lama (data masa K2): ditulis langsung lewat service ledger dengan izin minus.
    await prisma.$transaction(async (tx) => {
      await on.savings.lockBook(tx, s.anggota.id);
      await on.savings.insertLocked(tx, { membershipId: s.anggota.id, type: 'KOREKSI', amount: -40000, allowNegativeResult: true });
    });
    await on.service.correctByStaff(d.id, dto(s.itemA.id, 3, 14300), s.pengurusAuth); // +14300 => 2900
    const rows = await savingsRows(s.anggota.id);
    assert.equal(Number(rows[rows.length - 1].amount), 14300);
    assert.equal(Number(rows[rows.length - 1].balanceAfter), 2900);
  });

  it('hapus_setoran_VERIFIED_yang_membuat_saldo_minus_ditolak_setoran_tetap_ada', async () => {
    const s = await scenario();
    const d = await verified(s, on);
    await withdraw(s, 20000); // saldo 8600
    const rowsBefore = (await savingsRows(s.anggota.id)).length;
    const pointsBefore = (await pointRows(s.anggota.id)).length;
    await assert.rejects(on.service.remove(d.id, s.pengurusAuth), message(MSG_HAPUS_RP));
    assert.equal((await stored(d.id)).deletedAt, null, 'setoran tetap ada');
    assert.equal((await savingsRows(s.anggota.id)).length, rowsBefore);
    assert.equal((await pointRows(s.anggota.id)).length, pointsBefore, 'pembalikan poin ikut rollback');
  });

  it('hapus_setoran_VERIFIED_yang_tidak_membuat_minus_lolos', async () => {
    const s = await scenario();
    const d = await verified(s, on);
    await on.service.remove(d.id, s.pengurusAuth);
    assert.notEqual((await stored(d.id)).deletedAt, null);
    const rows = await savingsRows(s.anggota.id);
    assert.equal(Number(rows[rows.length - 1].balanceAfter), 0);
  });
});

describe('Pengaman: saldo poin tidak boleh minus', () => {
  before(async () => {
    prisma = prisma ?? (await createTestPrisma());
  });

  async function spentPointsScenario() {
    const s = await scenario();
    const r = await rules();
    assert.ok(depositPoints(1, r) < depositPoints(2, r) && depositPoints(1, r) > 0, 'prasyarat: aturan poin membedakan 1 kg dan 2 kg');
    const d = await verified(s, off); // poin 2 kg
    await pointsWallet.deductPoints(s.anggota.id, depositPoints(2, r), 'uji tukar poin'); // poin sudah dipakai (REDEEM)
    return { s, d, r };
  }

  it('koreksi_turun_yang_membuat_poin_minus_ditolak_rollback', async () => {
    const { s, d } = await spentPointsScenario();
    const before = await pointRows(s.anggota.id);
    await assert.rejects(off.service.correctByStaff(d.id, dto(s.itemA.id, 1, 14300), s.pengurusAuth), message(MSG_KOREKSI_POIN));
    assert.equal((await pointRows(s.anggota.id)).length, before.length, 'ledger poin tidak berubah (rollback)');
    const row = await stored(d.id);
    assert.equal(Number(row.totalWeightKg), 2);
    assert.equal(row.lines.length, 1);
    assert.equal(Number(row.lines[0].qty), 2, 'baris tidak ikut berubah');
  });

  it('hapus_yang_membuat_poin_minus_ditolak_rollback', async () => {
    const { s, d } = await spentPointsScenario();
    const before = await pointRows(s.anggota.id);
    await assert.rejects(off.service.remove(d.id, s.pengurusAuth), message(MSG_HAPUS_POIN));
    assert.equal((await pointRows(s.anggota.id)).length, before.length);
    assert.equal((await stored(d.id)).deletedAt, null);
    // EARN tetap menempel ke setoran (tidak berubah jadi ADJUST).
    assert.equal(await prisma.pointsLedgerEntry.count({ where: { transactionId: d.id, type: 'EARN' } }), 1);
  });

  it('koreksi_turun_poin_yang_tidak_membuat_minus_lolos', async () => {
    const s = await scenario();
    const d = await verified(s, off);
    await off.service.correctByStaff(d.id, dto(s.itemA.id, 1, 14300), s.pengurusAuth);
    const rows = await pointRows(s.anggota.id);
    assert.equal(rows[rows.length - 1].balanceAfter, depositPoints(1, await rules()));
  });
});

describe('Pengaman: Admin Wilayah dibatasi wilayahnya', () => {
  before(async () => {
    prisma = prisma ?? (await createTestPrisma());
  });

  async function arena() {
    const s = await scenario('Antapani');
    const antapani = await makeAdmin('REGIONAL_ADMIN', ' ANTAPANI '); // beda huruf dan spasi: tetap dikenali
    const coblong = await makeAdmin('REGIONAL_ADMIN', 'Coblong');
    const superAdmin = await makeAdmin('SUPER_ADMIN', null);
    // Butir 2 (diputuskan pemilik): REGIONAL_ADMIN TANPA regionScope ditolak 403.
    const tanpaScope = await makeAdmin('REGIONAL_ADMIN', null);
    return { s, antapani, coblong, superAdmin, tanpaScope };
  }
  const wilayah = (e: unknown) => e instanceof ForbiddenException && /wilayah tugasnya/.test(e.message);
  const tanpaWilayah = (e: unknown) => e instanceof ForbiddenException && /belum memiliki wilayah tugas/.test(e.message);

  it('admin_antapani_boleh_koreksi_verifikasi_hapus_dan_baca', async () => {
    const { s, antapani } = await arena();
    const d = await s.deposit(2);
    await off.service.correctByStaff(d.id, { ...dto(s.itemB.id, 2, 9900), reason: 'Koreksi uji admin' }, antapani);
    assert.equal((await off.service.findOne(d.id, antapani)).id, d.id);
    assert.ok(Array.isArray(await off.service.getLogs(d.id, antapani)));
    const list = await off.service.findMany({ komunitasId: s.komunitas.id, pageSize: 100 } as never, antapani);
    assert.ok(list.items.some((i) => i.id === d.id));
    await off.service.updateStatus(d.id, 'VERIFIED', antapani);
    await off.settle();
    assert.equal((await stored(d.id)).status, 'VERIFIED');
    await off.service.remove(d.id, antapani, 'Hapus uji admin');
    assert.notEqual((await stored(d.id)).deletedAt, null);
    const d2 = await s.deposit(1);
    await off.service.updateStatus(d2.id, 'REJECTED', antapani, 'alasan uji');
    assert.equal((await stored(d2.id)).status, 'REJECTED');
  });

  it('admin_coblong_ditolak_403_untuk_setoran_antapani', async () => {
    const { s, coblong } = await arena();
    const d = await s.deposit(2);
    const v = await s.deposit(2, 'VERIFIED');
    await assert.rejects(off.service.correctByStaff(d.id, dto(s.itemB.id, 2, 9900), coblong), wilayah);
    await assert.rejects(off.service.remove(d.id, coblong), wilayah);
    await assert.rejects(off.service.updateStatus(d.id, 'VERIFIED', coblong), wilayah);
    await assert.rejects(off.service.updateStatus(d.id, 'REJECTED', coblong, 'alasan'), wilayah);
    await assert.rejects(off.service.setCashPaid(v.id, true, coblong), wilayah);
    await assert.rejects(off.service.findOne(d.id, coblong), wilayah);
    await assert.rejects(off.service.getLogs(d.id, coblong), wilayah);
    await assert.rejects(off.service.findMany({ komunitasId: s.komunitas.id } as never, coblong), wilayah);
    const row = await stored(d.id);
    assert.equal(row.status, 'SUBMITTED');
    assert.equal(row.deletedAt, null);
    assert.equal(Number(row.lines[0].qty), 2, 'tidak ada yang berubah');
  });

  it('daftar_tanpa_filter_komunitas_hanya_memuat_wilayah_admin', async () => {
    const { s, antapani, coblong, superAdmin } = await arena();
    const d = await s.deposit(2);
    const query = { anggotaMembershipId: s.anggota.id, pageSize: 100 } as never;
    assert.equal((await off.service.findMany(query, coblong)).items.length, 0);
    assert.deepEqual(
      (await off.service.findMany(query, antapani)).items.map((i) => i.id),
      [d.id]
    );
    assert.deepEqual(
      (await off.service.findMany(query, superAdmin)).items.map((i) => i.id),
      [d.id]
    );
    const luas = await off.service.findMany({ pageSize: 100 } as never, coblong);
    assert.ok(!luas.items.some((i) => i.id === d.id), 'daftar luas Coblong tidak memuat setoran Antapani');
  });

  it('super_admin_lolos_dan_regional_tanpa_regionScope_ditolak_403', async () => {
    const { s, superAdmin, tanpaScope } = await arena();
    const d = await s.deposit(2);
    assert.equal((await off.service.findOne(d.id, superAdmin)).id, d.id);
    await off.service.correctByStaff(d.id, { ...dto(s.itemB.id, 2, 9900), reason: 'Koreksi uji admin' }, superAdmin);
    // Butir 2 (diputuskan pemilik): tanpa regionScope ditolak untuk baca, daftar, koreksi, dan hapus.
    await assert.rejects(off.service.findOne(d.id, tanpaScope), tanpaWilayah);
    await assert.rejects(off.service.getLogs(d.id, tanpaScope), tanpaWilayah);
    await assert.rejects(off.service.findMany({ komunitasId: s.komunitas.id } as never, tanpaScope), tanpaWilayah);
    await assert.rejects(off.service.findMany({ pageSize: 100 } as never, tanpaScope), tanpaWilayah);
    await assert.rejects(off.service.correctByStaff(d.id, dto(s.itemA.id, 2, 14300), tanpaScope), tanpaWilayah);
    await assert.rejects(off.service.remove(d.id, tanpaScope), tanpaWilayah);
    await assert.rejects(off.service.updateStatus(d.id, 'VERIFIED', tanpaScope), tanpaWilayah);
    const row = await stored(d.id);
    assert.equal(row.status, 'SUBMITTED');
    assert.equal(row.deletedAt, null);
  });

  it('assertAccess_saldo_dan_poin_menolak_admin_luar_wilayah', async () => {
    const { s, antapani, coblong, superAdmin, tanpaScope } = await arena();
    const savings = new SavingsService(prisma, fakeConfig({}));
    for (const svc of [savings, pointsWallet]) {
      await assert.rejects(svc.assertAccess(coblong, s.anggota.id), wilayah);
      await svc.assertAccess(antapani, s.anggota.id);
      await svc.assertAccess(superAdmin, s.anggota.id);
      await assert.rejects(svc.assertAccess(tanpaScope, s.anggota.id), tanpaWilayah); // butir 2: ditolak
    }
    // Pemilik buku tetap lolos, pengguna biasa dari komunitas lain tetap ditolak.
    await savings.assertAccess(
      authUser(s.anggotaUser.id, [{ membershipId: s.anggota.id, komunitasId: s.komunitas.id, role: 'ANGGOTA' }]),
      s.anggota.id
    );
    await assert.rejects(savings.listKomunitasWithdrawalRequests(coblong, s.komunitas.id), wilayah);
    assert.deepEqual(await savings.listKomunitasWithdrawalRequests(antapani, s.komunitas.id), []);
  });
});
