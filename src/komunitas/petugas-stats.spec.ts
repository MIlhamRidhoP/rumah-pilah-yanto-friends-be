/**
 * Tes Statistik Petugas (GET komunitas/:komunitasId/petugas-stats) dan penanda `sumber` pada setoran.
 * Berjalan di rumahpilah_test. Jalankan lewat pembungkus uji: DATABASE_URL=<db uji> pnpm run test:statistik-petugas
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import type { PrismaService } from '../prisma/prisma.service';
import { CreateWasteTransactionDto } from '../waste-transactions/dto/create-waste-transaction.dto';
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
import { KomunitasController } from './komunitas.controller';
import { PetugasStatsService } from './petugas-stats.service';
import { WeighSessionsService } from './weigh-sessions.service';

let prisma: PrismaService;
let service: PetugasStatsService;
let guard: KomunitasRoleGuard;
const komunitasIds: string[] = [];
const txIds: string[] = [];

async function actor(komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') {
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}

/** Setoran fixture dengan pencatat, tanggal timbang (ISO), status, sumber, dan berat KG satu baris. */
async function deposit(input: {
  komunitasId: string;
  petugasMembershipId: string;
  recordedByMembershipId: string | null;
  weighedAt: string | null;
  kg: number;
  status?: 'SUBMITTED' | 'VERIFIED' | 'REJECTED';
  sumber?: 'KERTAS' | 'LANGSUNG';
  deletedAt?: Date;
}) {
  const d = await prisma.wasteTransaction.create({
    data: {
      komunitasId: input.komunitasId,
      petugasMembershipId: input.petugasMembershipId,
      recordedByMembershipId: input.recordedByMembershipId,
      wasteType: 'PLASTIK',
      status: input.status ?? 'SUBMITTED',
      totalWeightKg: input.kg,
      totalValue: input.kg * 1000,
      weighedAt: input.weighedAt ? new Date(input.weighedAt) : null,
      ...(input.sumber ? { metadata: { sumber: input.sumber } } : {}),
      ...(input.deletedAt ? { deletedAt: input.deletedAt } : {}),
      lines: {
        create: [
          {
            material: 'Bahan uji',
            wasteType: 'PLASTIK',
            direction: 'OUTPUT',
            qty: input.kg,
            uom: 'KG',
            unitPrice: 1000,
            subtotal: input.kg * 1000
          }
        ]
      }
    }
  });
  txIds.push(d.id);
  trackDeposit(d.id);
  return d;
}

describe('Statistik Petugas', () => {
  before(async () => {
    prisma = await createTestPrisma();
    service = new PetugasStatsService(prisma, new WeighSessionsService(prisma));
    guard = new KomunitasRoleGuard(new Reflector(), prisma);
  });
  after(async () => {
    if (komunitasIds.length > 0) {
      await prisma.weighSessionCheck.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
      await prisma.wasteCatalogItem.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    }
    if (txIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { entityId: { in: txIds } } });
      await prisma.pointsLedgerEntry.deleteMany({ where: { transactionId: { in: txIds } } });
    }
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('hanya_setoran_pemanggil_dihitung_dan_kertas_dipisah_dari_langsung', async () => {
    const k = await makeKomunitas(prisma);
    komunitasIds.push(k.id);
    const me = await actor(k.id, 'PETUGAS');
    const other = await actor(k.id, 'PETUGAS');
    const base = { komunitasId: k.id, petugasMembershipId: me.m.id };
    // Milik pemanggil: 2 langsung (1 menunggu, 1 terverifikasi), 1 kertas terverifikasi.
    await deposit({
      ...base,
      recordedByMembershipId: me.m.id,
      weighedAt: '2026-12-01T03:00:00Z',
      kg: 2.5,
      status: 'SUBMITTED',
      sumber: 'LANGSUNG'
    });
    await deposit({ ...base, recordedByMembershipId: me.m.id, weighedAt: '2026-12-01T05:00:00Z', kg: 1.25, status: 'VERIFIED' });
    await deposit({
      ...base,
      recordedByMembershipId: me.m.id,
      weighedAt: '2026-12-02T03:00:00Z',
      kg: 10,
      status: 'VERIFIED',
      sumber: 'KERTAS'
    });
    // Tidak dihitung: ditolak, terhapus, di luar rentang, milik petugas lain, tanpa pencatat.
    await deposit({ ...base, recordedByMembershipId: me.m.id, weighedAt: '2026-12-02T03:00:00Z', kg: 100, status: 'REJECTED' });
    await deposit({ ...base, recordedByMembershipId: me.m.id, weighedAt: '2026-12-02T03:00:00Z', kg: 100, deletedAt: new Date() });
    await deposit({ ...base, recordedByMembershipId: me.m.id, weighedAt: '2026-11-20T03:00:00Z', kg: 100 });
    await deposit({ ...base, recordedByMembershipId: other.m.id, weighedAt: '2026-12-01T03:00:00Z', kg: 100 });
    await deposit({ ...base, recordedByMembershipId: null, weighedAt: '2026-12-01T03:00:00Z', kg: 100 });

    const s = await service.stats(k.id, { from: '2026-12-01', to: '2026-12-03' }, me.auth);
    assert.equal(s.from, '2026-12-01');
    assert.equal(s.to, '2026-12-03');
    assert.deepEqual(s.total, { count: 3, kg: 13.75 });
    assert.deepEqual(s.langsung, { count: 2, kg: 3.75 });
    assert.deepEqual(s.kertas, { count: 1, kg: 10 });
    assert.deepEqual(s.menunggu, { count: 1, kg: 2.5 });
    assert.deepEqual(s.perDay, [
      { date: '2026-12-01', count: 2, kg: 3.75 },
      { date: '2026-12-02', count: 1, kg: 10 },
      { date: '2026-12-03', count: 0, kg: 0 }
    ]);

    const theirs = await service.stats(k.id, { from: '2026-12-01', to: '2026-12-03' }, other.auth);
    assert.deepEqual(theirs.total, { count: 1, kg: 100 });
  });

  it('tanggal_memakai_tanggal_timbang_wib_dan_cadangan_createdAt', async () => {
    const k = await makeKomunitas(prisma);
    komunitasIds.push(k.id);
    const me = await actor(k.id, 'PETUGAS');
    const base = { komunitasId: k.id, petugasMembershipId: me.m.id, recordedByMembershipId: me.m.id };
    // 17:30Z = 00:30 WIB hari berikutnya.
    await deposit({ ...base, weighedAt: '2026-12-04T17:30:00Z', kg: 1 });
    // 16:59Z masih hari yang sama di WIB (23:59).
    await deposit({ ...base, weighedAt: '2026-12-04T16:59:00Z', kg: 2 });
    const s = await service.stats(k.id, { from: '2026-12-04', to: '2026-12-05' }, me.auth);
    assert.deepEqual(s.perDay, [
      { date: '2026-12-04', count: 1, kg: 2 },
      { date: '2026-12-05', count: 1, kg: 1 }
    ]);
    // Data lama tanpa weighedAt memakai createdAt.
    const lama = await deposit({ ...base, weighedAt: null, kg: 4 });
    const hari = lama.createdAt.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    const s2 = await service.stats(k.id, { from: hari, to: hari }, me.auth);
    assert.deepEqual(s2.total, { count: 1, kg: 4 });
  });

  it('sesi_total_dan_dicek_dalam_rentang', async () => {
    const k = await makeKomunitas(prisma);
    komunitasIds.push(k.id);
    const me = await actor(k.id, 'PETUGAS');
    const pengurus = await actor(k.id, 'PENGURUS');
    const rival = await actor(k.id, 'PETUGAS');
    const base = { komunitasId: k.id, petugasMembershipId: me.m.id };
    await deposit({ ...base, recordedByMembershipId: me.m.id, weighedAt: '2026-12-01T03:00:00Z', kg: 1 });
    await deposit({ ...base, recordedByMembershipId: me.m.id, weighedAt: '2026-12-02T03:00:00Z', kg: 1 });
    // Sesi komunitas mencakup setoran petugas lain; sesi 12-03 hanya berisi setoran rival.
    await deposit({ ...base, recordedByMembershipId: rival.m.id, weighedAt: '2026-12-03T03:00:00Z', kg: 1 });
    await deposit({ ...base, recordedByMembershipId: me.m.id, weighedAt: '2026-11-15T03:00:00Z', kg: 1 });
    await prisma.weighSessionCheck.create({
      data: { komunitasId: k.id, sessionDate: new Date('2026-12-01T00:00:00Z'), checkedById: pengurus.user.id }
    });
    await prisma.weighSessionCheck.create({
      data: { komunitasId: k.id, sessionDate: new Date('2026-11-15T00:00:00Z'), checkedById: pengurus.user.id }
    });
    const s = await service.stats(k.id, { from: '2026-12-01', to: '2026-12-31' }, me.auth);
    assert.deepEqual(s.sesi, { total: 3, dicek: 1 });
    assert.equal(s.total.count, 2);
  });

  it('rentang_tidak_sah_ditolak_maks_92_hari', async () => {
    const k = await makeKomunitas(prisma);
    komunitasIds.push(k.id);
    const me = await actor(k.id, 'PETUGAS');
    const call = (from?: string, to?: string) => service.stats(k.id, { from, to }, me.auth);
    await assert.rejects(call('2026-12-05', '2026-12-01'), BadRequestException);
    await assert.rejects(call(undefined, '2026-12-01'), BadRequestException);
    await assert.rejects(call('2026-12-01', undefined), BadRequestException);
    await assert.rejects(call('2026-12-1', '2026-12-05'), BadRequestException);
    await assert.rejects(call('2026-02-30', '2026-03-05'), BadRequestException);
    await assert.rejects(call('2026-01-01', '2026-04-03'), /92 hari/); // 93 hari inklusif
    const ok = await call('2026-01-01', '2026-04-02'); // tepat 92 hari
    assert.equal(ok.perDay.length, 92);
    const sehari = await call('2026-12-01', '2026-12-01');
    assert.equal(sehari.perDay.length, 1);
  });

  it('guard_anggota_dan_petugas_komunitas_lain_403_pengurus_dan_petugas_lolos', async () => {
    const k = await makeKomunitas(prisma);
    const other = await makeKomunitas(prisma);
    komunitasIds.push(k.id, other.id);
    const petugas = await actor(k.id, 'PETUGAS');
    const pengurus = await actor(k.id, 'PENGURUS');
    const anggota = await actor(k.id, 'ANGGOTA');
    const foreign = await actor(other.id, 'PETUGAS');
    const pass = (user: unknown) => {
      const ctx = {
        getHandler: () => KomunitasController.prototype.petugasStats,
        getClass: () => KomunitasController,
        switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId: k.id }, body: {} }) })
      } as unknown as ExecutionContext;
      return Promise.resolve().then(() => guard.canActivate(ctx));
    };
    assert.equal(await pass(petugas.auth), true);
    assert.equal(await pass(pengurus.auth), true);
    await assert.rejects(pass(anggota.auth), ForbiddenException);
    await assert.rejects(pass(foreign.auth), ForbiddenException);
  });

  it('pengurus_hanya_melihat_setoran_yang_dicatatnya_sendiri', async () => {
    const k = await makeKomunitas(prisma);
    komunitasIds.push(k.id);
    const petugas = await actor(k.id, 'PETUGAS');
    const pengurus = await actor(k.id, 'PENGURUS');
    const base = { komunitasId: k.id, petugasMembershipId: petugas.m.id, weighedAt: '2026-12-01T03:00:00Z' };
    await deposit({ ...base, recordedByMembershipId: petugas.m.id, kg: 5 });
    await deposit({ ...base, recordedByMembershipId: pengurus.m.id, kg: 3 });
    const s = await service.stats(k.id, { from: '2026-12-01', to: '2026-12-01' }, pengurus.auth);
    assert.deepEqual(s.total, { count: 1, kg: 3 });
  });

  it('create_setoran_menyimpan_sumber_ke_metadata_dan_menolak_nilai_lain', async () => {
    const k = await makeKomunitas(prisma, 0);
    komunitasIds.push(k.id);
    const petugas = await actor(k.id, 'PETUGAS');
    const anggota = await actor(k.id, 'ANGGOTA');
    const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 3000 });
    const svc = buildWasteService(prisma, { ledgerWrite: false });
    (svc.service as unknown as { notifications: unknown }).notifications = { notify: async () => undefined };
    const body = (extra: Record<string, unknown>) => ({
      komunitasId: k.id,
      anggotaMembershipId: anggota.m.id,
      totalWeightKg: 2,
      lines: [{ catalogItemId: item.id, material: 'Bahan uji', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 3000 }],
      ...extra
    });
    const kertas = await svc.service.create(body({ sumber: 'KERTAS', clientRequestId: `uji-${randomUUID()}` }) as never, petugas.auth);
    const tanpa = await svc.service.create(body({}) as never, petugas.auth);
    await svc.settle();
    trackDeposit(kertas.id);
    trackDeposit(tanpa.id);
    txIds.push(kertas.id, tanpa.id);
    const rows = await prisma.wasteTransaction.findMany({ where: { id: { in: [kertas.id, tanpa.id] } } });
    const meta = (id: string) => rows.find((r) => r.id === id)?.metadata as Record<string, unknown>;
    assert.equal(meta(kertas.id).sumber, 'KERTAS');
    assert.equal(meta(kertas.id).recordedByUserId, petugas.user.id, 'metadata lain tetap ditulis');
    assert.equal(meta(tanpa.id).sumber, undefined);

    const ya = await validate(plainToInstance(CreateWasteTransactionDto, body({ sumber: 'LANGSUNG' })));
    const tidak = await validate(plainToInstance(CreateWasteTransactionDto, body({ sumber: 'LAIN' })));
    assert.equal(ya.filter((e) => e.property === 'sumber').length, 0);
    assert.equal(tidak.filter((e) => e.property === 'sumber').length, 1);

    // Terhitung sebagai kertas/langsung di statistik pemanggil (tanggal = hari ini WIB).
    const hari = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
    const s = await service.stats(k.id, { from: hari, to: hari }, petugas.auth);
    assert.equal(s.total.count, 2);
    assert.equal(s.kertas.count, 1);
    assert.equal(s.langsung.count, 1);
  });
});
