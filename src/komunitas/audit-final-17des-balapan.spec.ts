/**
 * N-7: pembuatan pertama baris unik (sesi timbang, kurs) oleh banyak permintaan paralel tidak boleh 500 (P2002 pada upsert).
 * N-6: `achievements` mengembalikan rincian (nama) hanya untuk anggota/staf/Admin sewilayah; angka agregat tetap terbuka.
 * Berjalan di rumahpilah_test. Jalankan: pnpm test:balapan
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../prisma/prisma.service';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { authUser, cleanupFixtures, createTestPrisma, makeDeposit, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { toAuthUser } from '../auth/auth-user.mapper';
import { isTulisAnggotaNonaktif } from '../common/guards/jwt-auth.guard';
import { KomunitasService } from './komunitas.service';
import { WeighSessionsService } from './weigh-sessions.service';

let prisma: PrismaService;
const komunitasIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
});

after(async () => {
  if (komunitasIds.length > 0) {
    const where = { komunitasId: { in: komunitasIds } };
    const entityTypes = ['WeighSessionCheck', 'WeighSessionNote', 'WeighSessionCounter'];
    await prisma.auditLog.deleteMany({ where: { komunitasId: { in: komunitasIds }, entityType: { in: entityTypes } } });
    await prisma.weighSessionCheck.deleteMany({ where });
    await prisma.weighSessionNote.deleteMany({ where });
    await prisma.weighSessionCounter.deleteMany({ where });
    await prisma.exchangeRate.deleteMany({ where });
    await prisma.auditLog.deleteMany({ where });
    await prisma.wasteTransaction.deleteMany({ where });
    await prisma.komunitasMembership.deleteMany({ where });
  }
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function dunia() {
  const k = await makeKomunitas(prisma);
  komunitasIds.push(k.id);
  const uPengurus = await makeUser(prisma);
  const uPetugas = await makeUser(prisma);
  const uAnggota = await makeUser(prisma);
  const uLuar = await makeUser(prisma);
  const mPengurus = await makeMembership(prisma, uPengurus.id, k.id, 'PENGURUS');
  const mPetugas = await makeMembership(prisma, uPetugas.id, k.id, 'PETUGAS');
  const mAnggota = await makeMembership(prisma, uAnggota.id, k.id, 'ANGGOTA');
  return {
    k,
    mPengurus,
    mPetugas,
    mAnggota,
    pengurus: authUser(uPengurus.id, [{ membershipId: mPengurus.id, komunitasId: k.id, role: 'PENGURUS' }]),
    anggota: authUser(uAnggota.id, [{ membershipId: mAnggota.id, komunitasId: k.id, role: 'ANGGOTA' }]),
    luar: authUser(uLuar.id, [])
  };
}

const PARALEL = 8;
const paralel = <T>(fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: PARALEL }, (_, i) => fn(i)));

describe('N-7: balapan pembuatan pertama baris unik', () => {
  it('markChecked_8_paralel_semua_berhasil_dan_satu_baris', async () => {
    const w = await dunia();
    const svc = new WeighSessionsService(prisma);
    const hasil = await paralel(() => svc.markChecked(w.k.id, '2026-12-01', w.pengurus));
    assert.equal(hasil.length, PARALEL);
    assert.ok(hasil.every((h) => h.checked === true));
    assert.equal(await prisma.weighSessionCheck.count({ where: { komunitasId: w.k.id } }), 1);
  });

  it('setPaperTotal_8_paralel_semua_berhasil_dan_satu_baris', async () => {
    const w = await dunia();
    const svc = new WeighSessionsService(prisma);
    const hasil = await paralel((i) => svc.setPaperTotal(w.k.id, '2026-12-02', 1000 + i, w.pengurus));
    assert.equal(hasil.length, PARALEL);
    assert.equal(await prisma.weighSessionNote.count({ where: { komunitasId: w.k.id } }), 1);
  });

  it('setCountedBy_8_paralel_semua_berhasil_dan_satu_baris', async () => {
    const w = await dunia();
    const svc = new WeighSessionsService(prisma);
    await paralel((i) => svc.setCountedBy(w.k.id, '2026-12-03', i % 2 === 0 ? w.mPengurus.id : w.mPetugas.id, w.pengurus));
    assert.equal(await prisma.weighSessionCounter.count({ where: { komunitasId: w.k.id } }), 1);
  });

  it('kurs_bulan_pertama_8_paralel_semua_berhasil_dan_satu_baris', async () => {
    const w = await dunia();
    const svc = new ExchangeRatesService(prisma);
    const bulan = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
    await paralel((i) => svc.set(w.k.id, bulan, 100 + i, w.pengurus.id, undefined, w.pengurus));
    assert.equal(await prisma.exchangeRate.count({ where: { komunitasId: w.k.id } }), 1);
  });
});

describe('N-6: achievements membatasi rincian nama', () => {
  it('anggota_dan_staf_melihat_activityLog_orang_luar_hanya_agregat', async () => {
    const w = await dunia();
    await makeDeposit(prisma, { komunitasId: w.k.id, petugasMembershipId: w.mPetugas.id, anggotaMembershipId: w.mAnggota.id });
    const svc = new KomunitasService(prisma, null as never, null as never, null as never);
    const anggota = await svc.achievements(w.k.id, w.anggota);
    const pengurus = await svc.achievements(w.k.id, w.pengurus);
    const luar = await svc.achievements(w.k.id, w.luar);
    assert.equal(anggota.activityLog.length, 1);
    assert.equal(pengurus.activityLog.length, 1);
    assert.equal(luar.activityLog.length, 0);
    assert.equal(luar.totalTransactions, 1);
    assert.equal(luar.totalWeightKgAllTime, anggota.totalWeightKgAllTime);
  });
});

describe('Naik-turun peran tidak membuat anggota nonaktif', () => {
  it('Anggota_ke_Petugas_ke_Anggota_lalu_tulis_diizinkan', async () => {
    const w = await dunia();
    const svc = new KomunitasService(prisma, null as never, { notify: async () => undefined } as never, null as never);
    await svc.changeMemberRole(w.k.id, w.mAnggota.id, { role: 'PETUGAS' } as never, w.pengurus);
    await svc.changeMemberRole(w.k.id, w.mAnggota.id, { role: 'ANGGOTA' } as never, w.pengurus);
    const rows = await prisma.komunitasMembership.findMany({ where: { komunitasId: w.k.id, userId: w.anggota.id } });
    assert.ok(
      rows.some((r) => r.role === 'PETUGAS' && r.status === 'INACTIVE'),
      'baris Petugas lama INACTIVE'
    );
    const u = await prisma.user.findUniqueOrThrow({
      where: { id: w.anggota.id },
      include: { globalRoles: true, memberships: { include: { komunitas: { select: { name: true, verificationStatus: true } } } } }
    });
    const au = toAuthUser(u as never);
    assert.deepEqual(au.inactiveMemberships, []);
    assert.equal(
      isTulisAnggotaNonaktif(au, { method: 'POST', originalUrl: '/api/waste-transactions/self-report', body: { komunitasId: w.k.id } }),
      false
    );
    await prisma.notification.deleteMany({ where: { userId: w.anggota.id } });
  });
});
