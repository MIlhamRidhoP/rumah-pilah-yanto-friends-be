/**
 * Tes usulan kurs (GET /komunitas/:id/exchange-rates/suggestion): rumus, fallback riwayat, null, pembatasan, izin.
 * Dijalankan ke rumahpilah_test dengan DATABASE_URL eksplisit.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { PrismaService } from '../prisma/prisma.service';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { ExchangeRatesController } from './exchange-rates.controller';
import { ExchangeRatesService, wibStartMonthsAgo } from './exchange-rates.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit
} from '../savings/test-support';

let prisma: PrismaService;
let service: ExchangeRatesService;
const ledgerIds: string[] = [];

const NOW = new Date('2026-12-12T05:00:00.000Z');
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

async function setoran(
  komunitasId: string,
  membershipId: string,
  o: { value: number; points: number; at: Date; status?: 'VERIFIED' | 'SUBMITTED' | 'REJECTED' }
) {
  const d = await prisma.wasteTransaction.create({
    data: {
      komunitasId,
      petugasMembershipId: membershipId,
      anggotaMembershipId: membershipId,
      wasteType: 'PLASTIK',
      status: o.status ?? 'VERIFIED',
      totalWeightKg: 1,
      totalValue: o.value,
      weighedAt: o.at
    }
  });
  trackDeposit(d.id);
  if (o.points !== 0) {
    const e = await prisma.pointsLedgerEntry.create({
      data: { membershipId, transactionId: d.id, type: 'EARN', points: o.points, balanceAfter: o.points, description: 'uji usulan kurs' }
    });
    ledgerIds.push(e.id);
  }
  return d;
}

async function baru() {
  const k = await makeKomunitas(prisma);
  const u = await makeUser(prisma);
  const m = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
  return { k, u, m };
}

describe('Usulan kurs', () => {
  before(async () => {
    prisma = await createTestPrisma();
    service = new ExchangeRatesService(prisma);
  });

  after(async () => {
    await prisma.pointsLedgerEntry.deleteMany({ where: { id: { in: ledgerIds } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('normal: rumus Σ nilai / Σ poin dari 3 bulan terakhir, dibulatkan ke Rp 1', async () => {
    const { k, m } = await baru();
    await setoran(k.id, m.id, { value: 1000, points: 100, at: daysAgo(5) });
    await setoran(k.id, m.id, { value: 2000, points: 100, at: daysAgo(20) });
    await setoran(k.id, m.id, { value: 1001, points: 100, at: daysAgo(60) });
    // Σ nilai 4001 / Σ poin 300 = 13,336 -> 13
    const r = await service.suggestion(k.id, NOW);
    assert.equal(r.rupiahPerPoint, 13);
    assert.equal(r.basis.setoran, 3);
    assert.equal(r.basis.periode, '3_BULAN');
    assert.equal(r.basis.dariTanggal, daysAgo(60).toISOString());
    assert.equal(r.basis.sampaiTanggal, daysAgo(5).toISOString());
  });

  it('mengabaikan setoran bukan VERIFIED, tanpa poin, atau nilai 0', async () => {
    const { k, m } = await baru();
    await setoran(k.id, m.id, { value: 500, points: 50, at: daysAgo(1) });
    await setoran(k.id, m.id, { value: 500, points: 50, at: daysAgo(2) });
    await setoran(k.id, m.id, { value: 500, points: 50, at: daysAgo(3) });
    await setoran(k.id, m.id, { value: 99999, points: 1, at: daysAgo(4), status: 'SUBMITTED' });
    await setoran(k.id, m.id, { value: 99999, points: 1, at: daysAgo(4), status: 'REJECTED' });
    await setoran(k.id, m.id, { value: 99999, points: 0, at: daysAgo(4) });
    await setoran(k.id, m.id, { value: 0, points: 10, at: daysAgo(4) });
    const r = await service.suggestion(k.id, NOW);
    assert.equal(r.rupiahPerPoint, 10);
    assert.equal(r.basis.setoran, 3);
  });

  it('fallback: kurang dari 3 setoran dalam 3 bulan -> seluruh riwayat', async () => {
    const { k, m } = await baru();
    await setoran(k.id, m.id, { value: 1000, points: 100, at: daysAgo(10) });
    await setoran(k.id, m.id, { value: 1000, points: 100, at: daysAgo(30) });
    await setoran(k.id, m.id, { value: 3000, points: 100, at: daysAgo(200) });
    const r = await service.suggestion(k.id, NOW);
    assert.equal(r.basis.periode, 'SEMUA');
    assert.equal(r.basis.setoran, 3);
    assert.equal(r.rupiahPerPoint, 17); // 5000/300 = 16,67
    assert.equal(r.basis.dariTanggal, daysAgo(200).toISOString());
  });

  it('tanpa data -> rupiahPerPoint null', async () => {
    const { k } = await baru();
    const r = await service.suggestion(k.id, NOW);
    assert.equal(r.rupiahPerPoint, null);
    assert.deepEqual(r.basis, { setoran: 0, dariTanggal: null, sampaiTanggal: null, periode: 'SEMUA' });
  });

  it('pembatasan rentang: dijepit ke 1 dan ke 1.000.000', async () => {
    const rendah = await baru();
    for (const d of [1, 2, 3]) await setoran(rendah.k.id, rendah.m.id, { value: 1, points: 1000, at: daysAgo(d) });
    assert.equal((await service.suggestion(rendah.k.id, NOW)).rupiahPerPoint, 1);

    const tinggi = await baru();
    for (const d of [1, 2, 3]) await setoran(tinggi.k.id, tinggi.m.id, { value: 5_000_000_000, points: 1, at: daysAgo(d) });
    assert.equal((await service.suggestion(tinggi.k.id, NOW)).rupiahPerPoint, 1_000_000);
  });

  it('batas 3 bulan dihitung dari awal hari WIB', () => {
    assert.equal(wibStartMonthsAgo(new Date('2026-12-12T05:00:00.000Z'), 3).toISOString(), '2026-09-11T17:00:00.000Z');
    // 31 Mei WIB -> 28 Februari (dijepit)
    assert.equal(wibStartMonthsAgo(new Date('2027-05-31T05:00:00.000Z'), 3).toISOString(), '2027-02-27T17:00:00.000Z');
  });

  describe('izin', () => {
    const guard = () => new KomunitasRoleGuard(new Reflector(), prisma);
    const ctx = (user: ReturnType<typeof authUser>, komunitasId: string) =>
      ({
        getHandler: () => ExchangeRatesController.prototype.suggestion,
        getClass: () => ExchangeRatesController,
        switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId }, body: {} }) })
      }) as unknown as ExecutionContext;

    it('Pengurus dan Petugas komunitas itu lolos; Anggota dan komunitas lain ditolak', async () => {
      const { k, u, m } = await baru();
      const lain = await baru();
      const as = (role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS') => authUser(u.id, [{ membershipId: m.id, komunitasId: k.id, role }]);
      assert.equal(await guard().canActivate(ctx(as('PENGURUS'), k.id)), true);
      assert.equal(await guard().canActivate(ctx(as('PETUGAS'), k.id)), true);
      await assert.rejects(async () => guard().canActivate(ctx(as('ANGGOTA'), k.id)), ForbiddenException);
      await assert.rejects(async () => guard().canActivate(ctx(as('PENGURUS'), lain.k.id)), ForbiddenException);
    });
  });
});
