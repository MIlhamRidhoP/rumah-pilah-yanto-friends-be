/**
 * Rekap 1.0 (agregat per komunitas, hanya baca) dan nasabah aktif. Berjalan di rumahpilah_test.
 * Jalankan lewat pembungkus: pnpm test:rekap. Data uji dibuat sendiri lalu dibersihkan.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';
import { KomunitasController } from './komunitas.controller';
import { RekapService } from './rekap.service';

let prisma: PrismaService;
let service: RekapService;
let guard: KomunitasRoleGuard;

const suffix = randomUUID().slice(0, 8);
const KEC_A = `Rekap-A-${suffix}`;
const KEC_B = `Rekap-B-${suffix}`;

let k1: { id: string };
let k2: { id: string };
let mPengurus1: { id: string };
let mPetugas1: { id: string };
let mAnggota1: { id: string };
let mAnggota2: { id: string };
let mPengurus2: { id: string };
let uPengurus1: { id: string };
let uPetugas1: { id: string };
let uAnggota1: { id: string };
let uPengurus2: { id: string };
let uAdminIn: { id: string };
let uAdminOut: { id: string };
let uAdminNone: { id: string };
let uSuper: { id: string };
let itemA: { id: string };
let itemB: { id: string };
const pointIds: string[] = [];

async function makeAdmin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, regionScope: regionScope ?? null } });
  return u;
}

function ctxFor(handler: unknown, user: unknown, komunitasId: string): ExecutionContext {
  return {
    getHandler: () => handler,
    getClass: () => KomunitasController,
    switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId }, body: {} }) })
  } as unknown as ExecutionContext;
}

async function deposit(opts: {
  komunitasId: string;
  petugas: string;
  anggota: string | null;
  weighedAt: Date;
  lines: { catalogItemId: string; qty: number; unitPrice: number }[];
  status?: 'SUBMITTED' | 'VERIFIED';
  recordedBy?: string;
  poin?: number;
  deleted?: boolean;
}) {
  const d = await makeDepositWithLines(prisma, {
    komunitasId: opts.komunitasId,
    petugasMembershipId: opts.petugas,
    anggotaMembershipId: opts.anggota,
    weighedAt: opts.weighedAt,
    status: opts.status ?? 'VERIFIED',
    lines: opts.lines
  });
  if (opts.recordedBy || opts.deleted) {
    await prisma.wasteTransaction.update({
      where: { id: d.id },
      data: { ...(opts.recordedBy ? { recordedByMembershipId: opts.recordedBy } : {}), ...(opts.deleted ? { deletedAt: new Date() } : {}) }
    });
  }
  if (opts.poin && opts.anggota) {
    const e = await prisma.pointsLedgerEntry.create({
      data: {
        membershipId: opts.anggota,
        transactionId: d.id,
        type: 'EARN',
        points: opts.poin,
        balanceAfter: opts.poin,
        description: 'uji'
      }
    });
    pointIds.push(e.id);
  }
  return d;
}

before(async () => {
  prisma = await createTestPrisma();
  service = new RekapService(prisma);
  guard = new KomunitasRoleGuard(new Reflector(), prisma);

  k1 = await makeKomunitas(prisma);
  k2 = await makeKomunitas(prisma);
  await prisma.komunitas.update({ where: { id: k1.id }, data: { kecamatan: KEC_A, verificationStatus: 'APPROVED' } });
  await prisma.komunitas.update({ where: { id: k2.id }, data: { kecamatan: KEC_B, verificationStatus: 'APPROVED' } });

  uPengurus1 = await makeUser(prisma);
  uPetugas1 = await makeUser(prisma);
  uAnggota1 = await makeUser(prisma);
  const uAnggota2 = await makeUser(prisma);
  uPengurus2 = await makeUser(prisma);
  mPengurus1 = await makeMembership(prisma, uPengurus1.id, k1.id, 'PENGURUS');
  mPetugas1 = await makeMembership(prisma, uPetugas1.id, k1.id, 'PETUGAS');
  mAnggota1 = await makeMembership(prisma, uAnggota1.id, k1.id, 'ANGGOTA');
  mAnggota2 = await makeMembership(prisma, uAnggota2.id, k1.id, 'ANGGOTA');
  mPengurus2 = await makeMembership(prisma, uPengurus2.id, k2.id, 'PENGURUS');
  uAdminIn = await makeAdmin('REGIONAL_ADMIN', KEC_A);
  uAdminOut = await makeAdmin('REGIONAL_ADMIN', KEC_B);
  uAdminNone = await makeAdmin('REGIONAL_ADMIN');
  uSuper = await makeAdmin('SUPER_ADMIN');

  itemA = await makeCatalogItem(prisma, { komunitasId: k1.id, currentPrice: 1000 });
  itemB = await makeCatalogItem(prisma, { komunitasId: k1.id, currentPrice: 2000 });

  const base = { komunitasId: k1.id, petugas: mPetugas1.id };
  // Kalender 2026-03: 1 Mar = Minggu. Waktu UTC; WIB = UTC+7.
  await deposit({
    ...base,
    anggota: mAnggota1.id,
    weighedAt: new Date('2026-03-02T03:00:00Z'),
    lines: [
      { catalogItemId: itemA.id, qty: 10, unitPrice: 1000 },
      { catalogItemId: itemB.id, qty: 5, unitPrice: 2000 }
    ],
    poin: 15
  });
  await deposit({
    ...base,
    anggota: mAnggota2.id,
    weighedAt: new Date('2026-03-09T03:00:00Z'),
    lines: [{ catalogItemId: itemA.id, qty: 4, unitPrice: 1000 }],
    recordedBy: mPengurus1.id,
    poin: 4
  });
  // 15 Mar 17:30 UTC = 16 Mar 00:30 WIB: batas hari WIB.
  await deposit({
    ...base,
    anggota: mAnggota1.id,
    weighedAt: new Date('2026-03-15T17:30:00Z'),
    lines: [{ catalogItemId: itemA.id, qty: 1, unitPrice: 1000 }],
    poin: 1
  });
  // Tidak dihitung: menunggu, dihapus, di luar rentang (28 Feb, masuk periode sebelumnya), komunitas lain.
  await deposit({
    ...base,
    anggota: mAnggota1.id,
    weighedAt: new Date('2026-03-03T03:00:00Z'),
    lines: [{ catalogItemId: itemA.id, qty: 2, unitPrice: 1000 }],
    status: 'SUBMITTED'
  });
  await deposit({
    ...base,
    anggota: mAnggota1.id,
    weighedAt: new Date('2026-03-04T03:00:00Z'),
    lines: [{ catalogItemId: itemA.id, qty: 50, unitPrice: 1000 }],
    deleted: true
  });
  await deposit({
    ...base,
    anggota: mAnggota2.id,
    weighedAt: new Date('2026-02-28T03:00:00Z'),
    lines: [{ catalogItemId: itemA.id, qty: 3, unitPrice: 1000 }]
  });
  const itemK2 = await makeCatalogItem(prisma, { komunitasId: k2.id, currentPrice: 1000 });
  await deposit({
    komunitasId: k2.id,
    petugas: mPengurus2.id,
    anggota: null,
    weighedAt: new Date('2026-03-05T03:00:00Z'),
    lines: [{ catalogItemId: itemK2.id, qty: 99, unitPrice: 1000 }]
  });
  // Nasabah aktif: anggota2 menyetor 5 hari lalu (terverifikasi); anggota1 hanya menunggu 2 hari lalu (tidak dihitung).
  const lima = new Date(Date.now() - 5 * 86400000);
  await deposit({ ...base, anggota: mAnggota2.id, weighedAt: lima, lines: [{ catalogItemId: itemA.id, qty: 1, unitPrice: 1000 }] });
  await deposit({
    ...base,
    anggota: mAnggota1.id,
    weighedAt: new Date(Date.now() - 2 * 86400000),
    lines: [{ catalogItemId: itemA.id, qty: 1, unitPrice: 1000 }],
    status: 'SUBMITTED'
  });
});

after(async () => {
  await prisma.pointsLedgerEntry.deleteMany({ where: { id: { in: pointIds } } });
  await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: [uAdminIn.id, uAdminOut.id, uAdminNone.id, uSuper.id] } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

const Q = { dari: '2026-03-01', sampai: '2026-03-18', granularitas: 'mingguan' };

describe('1. angka rekap', () => {
  it('kpi_hanya_setoran_terverifikasi_komunitas_ini_dalam_rentang', async () => {
    const r = await service.rekap(k1.id, Q);
    assert.deepEqual(r.kpi, {
      totalKg: 20,
      setoranTerverifikasi: 3,
      nilaiRupiah: 25000,
      poinDiberikan: 20,
      anggotaMenyetor: 2,
      rataKgPerSetoran: 6.67,
      sesiTimbang: 3,
      sesiTerakhir: '2026-03-16'
    });
    assert.deepEqual(r.menunggu, { setoran: 1, kg: 2, nilaiRupiah: 2000 });
  });

  it('periode_sebelumnya_sepanjang_sama_tepat_sebelum_rentang', async () => {
    const r = await service.rekap(k1.id, Q);
    assert.equal(r.periodeSebelumnya.dari, '2026-02-11');
    assert.equal(r.periodeSebelumnya.sampai, '2026-02-28');
    assert.equal(r.periodeSebelumnya.totalKg, 3);
    assert.equal(r.periodeSebelumnya.setoranTerverifikasi, 1);
  });

  it('tren_mingguan_mulai_minggu_dipotong_rentang_dan_batas_hari_wib', async () => {
    const r = await service.rekap(k1.id, Q);
    assert.deepEqual(
      r.tren.map((b) => [b.kunci, b.mulai, b.akhir, b.penuh, b.kg, b.nilai, b.setoran]),
      [
        ['2026-03-01', '2026-03-01', '2026-03-07', true, 15, 20000, 1],
        ['2026-03-08', '2026-03-08', '2026-03-14', true, 4, 4000, 1],
        ['2026-03-15', '2026-03-15', '2026-03-18', false, 1, 1000, 1]
      ]
    );
  });

  it('tren_harian_menaruh_setoran_16_mar_wib_di_hari_16', async () => {
    const r = await service.rekap(k1.id, { ...Q, granularitas: 'harian' });
    assert.equal(r.tren.length, 18);
    assert.equal(r.tren.find((b) => b.kunci === '2026-03-16')?.kg, 1);
    assert.equal(r.tren.find((b) => b.kunci === '2026-03-15')?.kg, 0);
  });

  it('tren_bulanan_satu_ember', async () => {
    const r = await service.rekap(k1.id, { ...Q, granularitas: 'bulanan' });
    assert.deepEqual(
      r.tren.map((b) => [b.kunci, b.kg, b.setoran]),
      [['2026-03', 20, 3]]
    );
  });

  it('per_jenis_menurut_katalog_dengan_porsi_berat', async () => {
    const r = await service.rekap(k1.id, Q);
    assert.deepEqual(
      r.perJenis.map((j) => [j.catalogItemId, j.kg, j.nilai, j.porsiBerat]),
      [
        [itemA.id, 15, 15000, 75],
        [itemB.id, 5, 10000, 25]
      ]
    );
  });

  it('per_petugas_memakai_pencatat_sebenarnya', async () => {
    const r = await service.rekap(k1.id, Q);
    assert.deepEqual(
      r.perPetugas.map((p) => [p.membershipId, p.peran, p.setoran, p.kg, p.nilai]),
      [
        [mPetugas1.id, 'PETUGAS', 2, 16, 21000],
        [mPengurus1.id, 'PENGURUS', 1, 4, 4000]
      ]
    );
  });

  it('nasabah_aktif_30_hari_hanya_anggota_dengan_setoran_terverifikasi', async () => {
    const r = await service.nasabahAktif(k1.id);
    assert.equal(r.jumlah, 1);
    assert.equal(r.dariAnggotaAktif, 2);
    assert.equal(r.jendelaHari, 30);
    const rekap = await service.rekap(k1.id, Q);
    assert.deepEqual(rekap.nasabahAktif, { jumlah: 1, dariAnggotaAktif: 2, jendelaHari: 30 });
  });

  it('komunitas_tak_ada_404_dan_parameter_salah_400', async () => {
    await assert.rejects(service.rekap('tidak-ada', Q), (e: unknown) => (e as { status?: number }).status === 404);
    await assert.rejects(service.rekap(k1.id, { ...Q, granularitas: 'tahunan' }), BadRequestException);
    await assert.rejects(service.rekap(k1.id, { dari: '2026-03-20', sampai: '2026-03-01' }), BadRequestException);
    await assert.rejects(service.rekap(k1.id, { dari: '2025-01-01', sampai: '2026-03-01' }), BadRequestException);
    await assert.rejects(service.rekap(k1.id, { dari: '2026-02-30' }), BadRequestException);
  });
});

describe('2. akses', () => {
  const handlers = [KomunitasController.prototype.rekap, KomunitasController.prototype.nasabahAktif];

  it('pengurus_komunitas_sendiri_lolos', async () => {
    const u = authUser(uPengurus1.id, [{ membershipId: mPengurus1.id, komunitasId: k1.id, role: 'PENGURUS' }]);
    for (const h of handlers) assert.equal(await guard.canActivate(ctxFor(h, u, k1.id)), true);
  });

  it('pengurus_komunitas_lain_petugas_dan_anggota_403', async () => {
    const lain = authUser(uPengurus2.id, [{ membershipId: mPengurus2.id, komunitasId: k2.id, role: 'PENGURUS' }]);
    const petugas = authUser(uPetugas1.id, [{ membershipId: mPetugas1.id, komunitasId: k1.id, role: 'PETUGAS' }]);
    const anggota = authUser(uAnggota1.id, [{ membershipId: mAnggota1.id, komunitasId: k1.id, role: 'ANGGOTA' }]);
    for (const h of handlers) {
      for (const u of [lain, petugas, anggota]) {
        await assert.rejects(
          Promise.resolve().then(() => guard.canActivate(ctxFor(h, u, k1.id))),
          ForbiddenException
        );
      }
    }
  });

  it('admin_wilayah_dalam_wilayah_lolos_di_luar_wilayah_dan_tanpa_wilayah_403_super_admin_lolos', async () => {
    for (const h of handlers) {
      assert.equal(await guard.canActivate(ctxFor(h, authUser(uAdminIn.id, [], 'REGIONAL_ADMIN'), k1.id)), true);
      await assert.rejects(
        Promise.resolve(guard.canActivate(ctxFor(h, authUser(uAdminOut.id, [], 'REGIONAL_ADMIN'), k1.id))),
        ForbiddenException
      );
      await assert.rejects(
        Promise.resolve(guard.canActivate(ctxFor(h, authUser(uAdminNone.id, [], 'REGIONAL_ADMIN'), k1.id))),
        ForbiddenException
      );
      assert.equal(await guard.canActivate(ctxFor(h, authUser(uSuper.id, [], 'SUPER_ADMIN'), k1.id)), true);
    }
  });
});
