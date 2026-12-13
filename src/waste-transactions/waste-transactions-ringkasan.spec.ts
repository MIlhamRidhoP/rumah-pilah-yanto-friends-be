/**
 * Ringkasan dan ekspor CSV Admin Setoran (GET /waste-transactions/summary dan /export). Berjalan di rumahpilah_test.
 * Jalankan lewat pembungkus: pnpm test:ringkasan. Data uji dibuat sendiri (kecamatan acak) lalu dibersihkan.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit
} from '../savings/test-support';
import { csvCell, WasteTransactionsRingkasanService } from './waste-transactions-ringkasan.service';

let prisma: PrismaService;
let svc: WasteTransactionsRingkasanService;
let waste: ReturnType<typeof buildWasteService>['service'];

const suffix = randomUUID().slice(0, 8);
const KEC_A = `Ringkas-A-${suffix}`;
const KEC_B = `Ringkas-B-${suffix}`;
const HOUR = 60 * 60 * 1000;

let kA: { id: string; name: string };
let kB: { id: string; name: string };
let pengurusA: ReturnType<typeof authUser>;
let petugasA: ReturnType<typeof authUser>;
let anggotaA: ReturnType<typeof authUser>;
let superAuth: ReturnType<typeof authUser>;
let scopedAuth: ReturnType<typeof authUser>;
let noScopeAuth: ReturnType<typeof authUser>;
let memberA: { id: string; memberCode: string | null };
let memberNameA: string;

async function makeAdmin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN', regionScope?: string) {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, regionScope: regionScope ?? null } });
  return u;
}

async function deposit(input: {
  komunitasId: string;
  petugasMembershipId: string;
  anggotaMembershipId?: string | null;
  status: 'SUBMITTED' | 'VERIFIED' | 'REJECTED' | 'DRAFT';
  kg: number;
  wasteType?: 'PLASTIK' | 'KERTAS';
  ageHours?: number;
  metadata?: object;
  value?: number;
}) {
  const d = await prisma.wasteTransaction.create({
    data: {
      komunitasId: input.komunitasId,
      petugasMembershipId: input.petugasMembershipId,
      recordedByMembershipId: input.petugasMembershipId,
      anggotaMembershipId: input.anggotaMembershipId ?? null,
      wasteType: input.wasteType ?? 'PLASTIK',
      status: input.status,
      totalWeightKg: input.kg,
      totalValue: input.value ?? 1000,
      createdAt: new Date(Date.now() - (input.ageHours ?? 1) * HOUR),
      ...(input.metadata ? { metadata: input.metadata } : {}),
      lines: {
        create: [
          {
            material: 'Bahan uji',
            wasteType: input.wasteType ?? 'PLASTIK',
            direction: 'OUTPUT' as const,
            qty: input.kg,
            uom: 'KG' as const,
            unitPrice: 1,
            subtotal: input.kg
          }
        ]
      }
    }
  });
  trackDeposit(d.id);
  return d;
}

before(async () => {
  prisma = await createTestPrisma();
  svc = new WasteTransactionsRingkasanService(prisma);
  waste = buildWasteService(prisma).service;

  kA = await makeKomunitas(prisma);
  kB = await makeKomunitas(prisma);
  await prisma.komunitas.update({ where: { id: kA.id }, data: { kecamatan: KEC_A.toUpperCase(), name: `Ringkas ${suffix} A` } });
  await prisma.komunitas.update({ where: { id: kB.id }, data: { kecamatan: KEC_B, name: `Ringkas ${suffix} B` } });
  kA = { id: kA.id, name: `Ringkas ${suffix} A` };
  kB = { id: kB.id, name: `Ringkas ${suffix} B` };

  const uPengurus = await makeUser(prisma);
  const uPetugas = await makeUser(prisma);
  const uAnggota = await makeUser(prisma);
  const mPengurus = await makeMembership(prisma, uPengurus.id, kA.id, 'PENGURUS');
  const mPetugas = await makeMembership(prisma, uPetugas.id, kA.id, 'PETUGAS');
  const mAnggota = await makeMembership(prisma, uAnggota.id, kA.id, 'ANGGOTA');
  const mPetugasB = await makeMembership(prisma, (await makeUser(prisma)).id, kB.id, 'PETUGAS');
  memberA = { id: mAnggota.id, memberCode: mAnggota.memberCode };
  memberNameA = uAnggota.name;
  pengurusA = authUser(uPengurus.id, [{ membershipId: mPengurus.id, komunitasId: kA.id, role: 'PENGURUS' }]);
  petugasA = authUser(uPetugas.id, [{ membershipId: mPetugas.id, komunitasId: kA.id, role: 'PETUGAS' }]);
  anggotaA = authUser(uAnggota.id, [{ membershipId: mAnggota.id, komunitasId: kA.id, role: 'ANGGOTA' }]);

  const superU = await makeAdmin('SUPER_ADMIN');
  const scoped = await makeAdmin('REGIONAL_ADMIN', KEC_A);
  const noScope = await makeAdmin('REGIONAL_ADMIN');
  superAuth = authUser(superU.id, [], 'SUPER_ADMIN');
  scopedAuth = authUser(scoped.id, [], 'REGIONAL_ADMIN');
  noScopeAuth = authUser(noScope.id, [], 'REGIONAL_ADMIN');

  // Komunitas A: 2 SUBMITTED (1 lama 72 jam, 1 baru 1 jam), 1 VERIFIED, 1 REJECTED (alasan berformula), 1 DRAFT.
  await deposit({
    komunitasId: kA.id,
    petugasMembershipId: mPetugas.id,
    anggotaMembershipId: mAnggota.id,
    status: 'SUBMITTED',
    kg: 10,
    ageHours: 72
  });
  await deposit({
    komunitasId: kA.id,
    petugasMembershipId: mPetugas.id,
    anggotaMembershipId: mAnggota.id,
    status: 'SUBMITTED',
    kg: 5,
    ageHours: 1,
    wasteType: 'KERTAS'
  });
  await deposit({
    komunitasId: kA.id,
    petugasMembershipId: mPetugas.id,
    anggotaMembershipId: mAnggota.id,
    status: 'VERIFIED',
    kg: 20,
    ageHours: 100
  });
  await deposit({
    komunitasId: kA.id,
    petugasMembershipId: mPetugas.id,
    status: 'REJECTED',
    kg: 7,
    ageHours: 10,
    metadata: { rejection: { reason: '=HYPERLINK("http://x","klik"), "salah"\nbaris dua' } }
  });
  await deposit({ komunitasId: kA.id, petugasMembershipId: mPetugas.id, status: 'DRAFT', kg: 3, ageHours: 5 });
  // Komunitas B: 1 SUBMITTED lama, 1 VERIFIED.
  await deposit({ komunitasId: kB.id, petugasMembershipId: mPetugasB.id, status: 'SUBMITTED', kg: 4, ageHours: 49 });
  await deposit({ komunitasId: kB.id, petugasMembershipId: mPetugasB.id, status: 'VERIFIED', kg: 6, ageHours: 3 });
});

after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('csvCell', () => {
  it('escape_kutip_koma_baris_baru_dan_awalan_formula', () => {
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('x\ny'), '"x\ny"');
    for (const f of ['=1+1', '+1', '-1', '@SUM(A1)']) assert.equal(csvCell(f), `'${f}`);
    assert.equal(csvCell(12.5), '12.5');
    assert.equal(csvCell(null), '');
    assert.equal(csvCell('biasa'), 'biasa');
  });
});

describe('summary', () => {
  it('hitungan_status_berat_lebih_dari_2_hari_dan_komunitasCount_per_komunitas', async () => {
    const s = await svc.summary({ komunitasId: kA.id } as never, superAuth);
    assert.equal(s.total, 5);
    assert.deepEqual(s.byStatus, { SUBMITTED: 2, VERIFIED: 1, REJECTED: 1, DRAFT: 1 });
    assert.equal(s.totalWeightKg, 35); // 10 + 5 SUBMITTED + 20 VERIFIED
    assert.equal(s.komunitasCount, 1);
    assert.deepEqual(s.pendingOlderThan, { days: 2, count: 1 });
    assert.deepEqual(s.pendingByKomunitas, [{ komunitasId: kA.id, komunitasName: kA.name, pending: 2, pendingOlderThan2Days: 1 }]);
  });

  it('admin_wilayah_tanpa_komunitasId_hanya_sewilayah_dan_urut_pending_menurun', async () => {
    const s = await svc.summary({} as never, scopedAuth);
    assert.equal(s.total, 5); // hanya komunitas A (kecamatan KEC_A, beda huruf besar)
    assert.equal(s.komunitasCount, 1);
    assert.equal(s.pendingByKomunitas[0].komunitasId, kA.id);
  });

  it('super_admin_semua_wilayah_urut_pending_menurun_dan_batas_48_jam', async () => {
    const s = await svc.summary({ search: `Ringkas ${suffix}` } as never, superAuth);
    const mine = s.pendingByKomunitas.filter((p) => p.komunitasId === kA.id || p.komunitasId === kB.id);
    assert.equal(mine.length, 2);
    const a = mine.find((p) => p.komunitasId === kA.id)!;
    const b = mine.find((p) => p.komunitasId === kB.id)!;
    assert.equal(a.pending, 2);
    assert.equal(b.pending, 1);
    assert.equal(b.pendingOlderThan2Days, 1); // 49 jam > 48 jam
    assert.ok(s.pendingByKomunitas.indexOf(a) < s.pendingByKomunitas.indexOf(b));
    assert.equal(s.komunitasCount, 2);
    assert.equal(s.total, 7);
    for (let i = 1; i < s.pendingByKomunitas.length; i++) assert.ok(s.pendingByKomunitas[i - 1].pending >= s.pendingByKomunitas[i].pending);
    assert.ok(s.pendingByKomunitas.length <= 50);
  });

  it('filter_jenis_dan_tanggal', async () => {
    const kertas = await svc.summary({ komunitasId: kA.id, wasteType: 'KERTAS' } as never, superAuth);
    assert.equal(kertas.total, 1);
    assert.equal(kertas.totalWeightKg, 5);
    const sejak = new Date(Date.now() - 12 * HOUR).toISOString();
    const baru = await svc.summary({ komunitasId: kA.id, dateFrom: sejak } as never, superAuth);
    assert.equal(baru.total, 3); // 1 jam, 10 jam, 5 jam
    assert.deepEqual(baru.pendingOlderThan, { days: 2, count: 0 });
  });

  it('status_pada_query_diabaikan_ringkasan_semua_status', async () => {
    const s = await svc.summary({ komunitasId: kA.id, status: 'VERIFIED' } as never, superAuth);
    assert.equal(s.total, 5);
  });

  it('pengurus_dan_petugas_komunitas_sendiri_lolos_komunitas_lain_dan_tanpa_komunitasId_403', async () => {
    for (const u of [pengurusA, petugasA]) {
      assert.equal((await svc.summary({ komunitasId: kA.id } as never, u)).total, 5);
      await assert.rejects(svc.summary({ komunitasId: kB.id } as never, u), ForbiddenException);
      await assert.rejects(svc.summary({} as never, u), ForbiddenException);
    }
  });

  it('anggota_ditolak', async () => {
    await assert.rejects(svc.summary({ komunitasId: kA.id } as never, anggotaA), ForbiddenException);
    await assert.rejects(svc.summary({} as never, anggotaA), ForbiddenException);
  });

  it('admin_wilayah_komunitas_luar_wilayah_403_dan_regional_tanpa_scope_403', async () => {
    await assert.rejects(svc.summary({ komunitasId: kB.id } as never, scopedAuth), ForbiddenException);
    assert.equal((await svc.summary({ komunitasId: kA.id } as never, scopedAuth)).total, 5);
    const pesan = /belum memiliki wilayah tugas/;
    await assert.rejects(
      svc.summary({ komunitasId: kA.id } as never, noScopeAuth),
      (e: unknown) => e instanceof ForbiddenException && pesan.test(e.message)
    );
    await assert.rejects(svc.summary({} as never, noScopeAuth), (e: unknown) => e instanceof ForbiddenException && pesan.test(e.message));
  });
});

describe('export', () => {
  it('hanya_admin_global_pengurus_petugas_anggota_403', async () => {
    for (const u of [pengurusA, petugasA, anggotaA]) {
      await assert.rejects(svc.exportCsv({ komunitasId: kA.id } as never, u), ForbiddenException);
    }
  });

  it('pagar_wilayah_dan_regional_tanpa_scope_403', async () => {
    await assert.rejects(svc.exportCsv({ komunitasId: kB.id } as never, scopedAuth), ForbiddenException);
    await assert.rejects(svc.exportCsv({} as never, noScopeAuth), /belum memiliki wilayah tugas/);
    const r = await svc.exportCsv({} as never, scopedAuth);
    assert.equal(r.count, 5);
  });

  it('isi_csv_header_kolom_escape_formula_filter_status_dan_nama_berkas', async () => {
    const r = await svc.exportCsv({ komunitasId: kA.id } as never, superAuth, new Date('2026-12-05T10:00:00Z'));
    assert.equal(r.filename, 'setoran-2026-12-05.csv');
    assert.equal(r.count, 5);
    assert.equal(r.truncated, false);
    assert.ok(
      r.csv.startsWith(
        '﻿id,tanggal_catat,tanggal_timbang,status,komunitas,kecamatan,nama_anggota,kode_anggota,dicatat_oleh,jenis,berat_kg,nilai,alasan_tolak\r\n'
      )
    );
    // Alasan tolak: diawali ' (formula), kutip digandakan, dikutip karena koma/kutip/baris baru.
    assert.ok(r.csv.includes(`"'=HYPERLINK(""http://x"",""klik""), ""salah""\nbaris dua"`));
    assert.ok(r.csv.includes(`,${memberNameA},${memberA.memberCode},`));
    assert.ok(r.csv.includes(',Kertas,5,1000,'));
    assert.ok(r.csv.includes(`,${KEC_A.toUpperCase()},`));

    const verified = await svc.exportCsv({ komunitasId: kA.id, status: 'VERIFIED' } as never, superAuth);
    assert.equal(verified.count, 1);
    assert.ok(verified.csv.includes(',VERIFIED,'));
  });

  it('auditlog_tertulis_tanpa_data_pribadi', async () => {
    await svc.exportCsv({ komunitasId: kA.id, search: `Ringkas ${suffix}` } as never, superAuth);
    const log = await prisma.auditLog.findFirstOrThrow({
      where: { actorId: superAuth.id, action: 'WASTE_TRANSACTIONS_EXPORTED' },
      orderBy: { createdAt: 'desc' }
    });
    assert.equal(log.entityType, 'WasteTransaction');
    const diff = log.diff as Record<string, unknown>;
    assert.equal(diff.count, 5);
    assert.equal(diff.truncated, false);
    assert.equal(diff.hasSearch, true);
    assert.equal(diff.komunitasId, kA.id);
    assert.ok(!JSON.stringify(diff).includes(suffix));
    // Ekspor yang ditolak tidak menulis AuditLog.
    const before = await prisma.auditLog.count({ where: { actorId: anggotaA.id, action: 'WASTE_TRANSACTIONS_EXPORTED' } });
    await assert.rejects(svc.exportCsv({ komunitasId: kA.id } as never, anggotaA), ForbiddenException);
    assert.equal(await prisma.auditLog.count({ where: { actorId: anggotaA.id, action: 'WASTE_TRANSACTIONS_EXPORTED' } }), before);
  });
});

describe('daftar: memberCode', () => {
  it('findMany_menyertakan_memberCode_anggota_dan_null_tanpa_anggota', async () => {
    const list = await waste.findMany({ komunitasId: kA.id, pageSize: 50 } as never, authUser(superAuth.id, [], 'SUPER_ADMIN'));
    const withMember = list.items.filter((i) => i.anggotaName);
    const without = list.items.filter((i) => !i.anggotaName);
    assert.equal(withMember.length, 3);
    assert.ok(withMember.every((i) => i.memberCode === memberA.memberCode));
    assert.ok(without.every((i) => i.memberCode === null));
  });
});
