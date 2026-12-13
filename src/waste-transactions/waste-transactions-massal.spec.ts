/**
 * Tes verifikasi massal (POST /waste-transactions/bulk-status): hasil sebagian gagal, pesan sama dengan updateStatus,
 * poin EARN tertulis sekali per setoran, batas 100 dan id ganda ditolak. Berjalan di rumahpilah_test.
 * Jalankan lewat pembungkus uji: pnpm run test:massal
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { PrismaService } from '../prisma/prisma.service';
import { BulkStatusDto } from './dto/bulk-status.dto';
import { AntreanService } from '../komunitas/antrean.service';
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

let prisma: PrismaService;
let svc: ReturnType<typeof buildWasteService>;

async function scenario() {
  const komunitas = await makeKomunitas(prisma, 0);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const item = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 3000 });
  const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
  const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  const deposit = (status: 'SUBMITTED' | 'VERIFIED' = 'SUBMITTED', extra: { anggotaMembershipId?: string; metadata?: object } = {}) =>
    makeDepositWithLines(prisma, {
      komunitasId: komunitas.id,
      petugasMembershipId: petugas.id,
      anggotaMembershipId: extra.anggotaMembershipId ?? anggota.id,
      status,
      ...(extra.metadata ? { metadata: extra.metadata } : {}),
      lines: [{ catalogItemId: item.id, qty: 2, unitPrice: 3000 }]
    });
  return { komunitas, anggota, petugas, petugasUser, pengurus, petugasAuth, pengurusAuth, deposit };
}

const earnRows = (transactionId: string) => prisma.pointsLedgerEntry.count({ where: { transactionId, type: 'EARN' } });
const statusOf = async (id: string) => (await prisma.wasteTransaction.findUniqueOrThrow({ where: { id } })).status;

async function pesanTunggal(id: string, user: ReturnType<typeof authUser>) {
  try {
    await svc.service.updateStatus(id, 'VERIFIED', user);
  } catch (e) {
    const err = e as { getStatus(): number; getResponse(): { message?: string } | string };
    const body = err.getResponse();
    return { status: err.getStatus(), message: typeof body === 'string' ? body : String(body.message) };
  }
  throw new Error('seharusnya gagal');
}

describe('Verifikasi massal setoran', () => {
  before(async () => {
    prisma = await createTestPrisma();
    svc = buildWasteService(prisma, { ledgerWrite: false });
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('semua_berhasil_poin_EARN_sekali_per_setoran', async () => {
    const s = await scenario();
    const ds = [await s.deposit(), await s.deposit(), await s.deposit()];
    const res = await svc.service.bulkVerify(
      ds.map((d) => d.id),
      s.petugasAuth
    );
    await svc.settle();
    assert.equal(res.verified, 3);
    assert.equal(res.failed, 0);
    assert.deepEqual(
      res.results,
      ds.map((d) => ({ id: d.id, ok: true }))
    );
    for (const d of ds) {
      assert.equal(await statusOf(d.id), 'VERIFIED');
      assert.equal(await earnRows(d.id), 1);
    }
    // Kirim ulang: semua gagal "sudah diverifikasi", poin tetap sekali.
    const ulang = await svc.service.bulkVerify(
      ds.map((d) => d.id),
      s.petugasAuth
    );
    await svc.settle();
    assert.equal(ulang.failed, 3);
    for (const d of ds) assert.equal(await earnRows(d.id), 1);
  });

  it('sebagian_gagal_pesan_sama_dengan_updateStatus_dan_yang_lain_tetap_berjalan', async () => {
    const s = await scenario();
    const ok1 = await s.deposit();
    const sudah = await s.deposit('VERIFIED');
    const milikSendiri = await s.deposit('SUBMITTED', {
      anggotaMembershipId: s.petugas.id,
      metadata: { recordedByUserId: s.petugasUser.id }
    });
    const ok2 = await s.deposit();
    const lain = await scenario();
    const luar = await lain.deposit();
    const ditangguhkan = await scenario();
    const susp = await ditangguhkan.deposit();
    await prisma.komunitas.update({ where: { id: ditangguhkan.komunitas.id }, data: { suspendedAt: new Date() } });
    // Petugas s memverifikasi setoran komunitas lain dan yang ditangguhkan: ditolak hak akses / penangguhan.
    const ids = [ok1.id, sudah.id, milikSendiri.id, luar.id, ok2.id, 'id-tidak-ada'];
    const res = await svc.service.bulkVerify(ids, s.petugasAuth);
    await svc.settle();
    assert.equal(res.verified, 2);
    assert.equal(res.failed, 4);
    const by = new Map(res.results.map((r) => [r.id, r]));
    assert.deepEqual(by.get(ok1.id), { id: ok1.id, ok: true });
    assert.deepEqual(by.get(ok2.id), { id: ok2.id, ok: true });
    for (const id of [sudah.id, milikSendiri.id, luar.id]) {
      const r = by.get(id)!;
      assert.equal(r.ok, false);
      const tunggal = await pesanTunggal(id, s.petugasAuth);
      assert.deepEqual({ status: (r as { status: number }).status, message: (r as { message: string }).message }, tunggal);
    }
    assert.match((by.get(milikSendiri.id) as { message: string }).message, /Setoran pribadi Petugas hanya dapat diproses Pengurus/);
    assert.equal((by.get(sudah.id) as { message: string }).message, 'Setoran ini sudah diverifikasi.');
    assert.equal((by.get('id-tidak-ada') as { status: number }).status, 404);
    assert.equal(await earnRows(ok1.id), 1);
    assert.equal(await earnRows(ok2.id), 1);
    assert.equal(await earnRows(milikSendiri.id), 0);
    assert.equal(await statusOf(milikSendiri.id), 'SUBMITTED');

    // Komunitas ditangguhkan: pengurusnya mencoba.
    const rs = await svc.service.bulkVerify([susp.id], ditangguhkan.pengurusAuth);
    assert.equal(rs.failed, 1);
    const f = rs.results[0] as { ok: false; status: number; message: string };
    assert.equal(f.status, 403);
    assert.match(f.message, /ditangguhkan/);
    assert.equal(await statusOf(susp.id), 'SUBMITTED');
    assert.equal(await earnRows(susp.id), 0);
  });

  it('admin_wilayah_luar_wilayah_gagal_di_dalam_wilayah_berhasil', async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const dalam = await scenario();
    const luar = await scenario();
    await prisma.komunitas.update({ where: { id: dalam.komunitas.id }, data: { kecamatan: `Dalam-${suffix}` } });
    await prisma.komunitas.update({ where: { id: luar.komunitas.id }, data: { kecamatan: `Luar-${suffix}` } });
    const u = await makeUser(prisma);
    await prisma.globalRoleAssignment.create({ data: { userId: u.id, role: 'REGIONAL_ADMIN', regionScope: `Dalam-${suffix}` } });
    const admin = authUser(u.id, [], 'REGIONAL_ADMIN');
    const d1 = await dalam.deposit();
    const d2 = await luar.deposit();
    const res = await svc.service.bulkVerify([d1.id, d2.id], admin);
    await svc.settle();
    assert.equal(res.verified, 1);
    assert.equal(res.failed, 1);
    assert.deepEqual(res.results[0], { id: d1.id, ok: true });
    assert.equal((res.results[1] as { status: number }).status, 403);
    assert.equal(await statusOf(d2.id), 'SUBMITTED');
    assert.equal(await earnRows(d2.id), 0);
    await prisma.globalRoleAssignment.deleteMany({ where: { userId: u.id } });
  });

  it('anggota_biasa_ditolak_per_setoran', async () => {
    const s = await scenario();
    const d = await s.deposit();
    const anggotaUser = await makeUser(prisma);
    const auth = authUser(anggotaUser.id, [{ membershipId: s.anggota.id, komunitasId: s.komunitas.id, role: 'ANGGOTA' }]);
    const res = await svc.service.bulkVerify([d.id], auth);
    assert.equal(res.failed, 1);
    assert.equal((res.results[0] as { status: number }).status, 403);
    assert.equal(await statusOf(d.id), 'SUBMITTED');
  });

  it('validasi_batas_100_id_ganda_dan_status', async () => {
    const cek = (body: object) => validate(plainToInstance(BulkStatusDto, body));
    assert.equal((await cek({ ids: ['a'], status: 'VERIFIED' })).length, 0);
    const seratus = Array.from({ length: 100 }, (_, i) => `id${i}`);
    assert.equal((await cek({ ids: seratus, status: 'VERIFIED' })).length, 0);
    assert.ok((await cek({ ids: [...seratus, 'lebih'], status: 'VERIFIED' })).length > 0);
    assert.ok((await cek({ ids: [], status: 'VERIFIED' })).length > 0);
    const ganda = await cek({ ids: ['a', 'a'], status: 'VERIFIED' });
    assert.ok(ganda.some((e) => e.constraints && 'arrayUnique' in e.constraints));
    assert.ok((await cek({ ids: ['a'], status: 'REJECTED' })).length > 0);
    assert.ok((await cek({ ids: [1], status: 'VERIFIED' })).length > 0);
  });

  it('pemisahan_tugas_pesan_jelas_dan_flag_bisaSayaVerifikasi_di_daftar_dan_antrean', async () => {
    const s = await scenario();
    // Setoran milik Pengurus (dicatat Petugas untuknya): hanya Petugas.
    const milikPengurus = await s.deposit('SUBMITTED', {
      anggotaMembershipId: s.pengurus.id,
      metadata: { recordedByUserId: s.petugasUser.id }
    });
    // Setoran pribadi Petugas: hanya Pengurus.
    const pribadiPetugas = await s.deposit('SUBMITTED', {
      anggotaMembershipId: s.petugas.id,
      metadata: { recordedByUserId: s.petugasUser.id }
    });
    const biasa = await s.deposit();
    const pesan = async (id: string, user: ReturnType<typeof authUser>) => (await pesanTunggal(id, user)).message;
    assert.equal(
      await pesan(milikPengurus.id, s.pengurusAuth),
      'Setoran ini milik Pengurus komunitas, jadi hanya Petugas yang dapat memverifikasi transaksi ini.'
    );
    assert.equal(
      await pesan(pribadiPetugas.id, s.petugasAuth),
      'Setoran pribadi Petugas hanya dapat diproses Pengurus — Anda tidak dapat memverifikasi transaksi ini.'
    );
    const anggotaUser = await makeUser(prisma);
    const anggotaMs = await makeMembership(prisma, anggotaUser.id, s.komunitas.id, 'ANGGOTA');
    await assert.rejects(
      svc.service.assertCanVerify(
        { komunitasId: s.komunitas.id, anggotaMembershipId: null, selfReported: false, metadata: null },
        authUser(anggotaUser.id, [{ membershipId: anggotaMs.id, komunitasId: s.komunitas.id, role: 'ANGGOTA' }]),
        'memverifikasi transaksi ini'
      ),
      /Hanya Petugas atau Pengurus komunitas yang dapat memverifikasi transaksi ini/
    );

    const daftar = async (user: ReturnType<typeof authUser>) => {
      const res = await svc.service.findMany({ komunitasId: s.komunitas.id, status: 'SUBMITTED', page: 1, pageSize: 50 } as never, user);
      return new Map(res.items.map((i) => [i.id, i]));
    };
    const antrean = async (user: ReturnType<typeof authUser>) => {
      const res = await new AntreanService(prisma).get(s.komunitas.id, { kind: 'SETORAN' }, user);
      return new Map(res.items.map((i) => [i.id, i]));
    };
    for (const baca of [daftar, antrean]) {
      const sebagaiPengurus = await baca(s.pengurusAuth);
      assert.equal(sebagaiPengurus.get(milikPengurus.id)?.verifikasiOleh, 'PETUGAS_SAJA');
      assert.equal(sebagaiPengurus.get(milikPengurus.id)?.bisaSayaVerifikasi, false);
      assert.equal(sebagaiPengurus.get(pribadiPetugas.id)?.verifikasiOleh, 'PENGURUS_SAJA');
      assert.equal(sebagaiPengurus.get(pribadiPetugas.id)?.bisaSayaVerifikasi, true);
      assert.equal(sebagaiPengurus.get(biasa.id)?.verifikasiOleh, null);
      assert.equal(sebagaiPengurus.get(biasa.id)?.bisaSayaVerifikasi, true);
      const sebagaiPetugas = await baca(s.petugasAuth);
      assert.equal(sebagaiPetugas.get(milikPengurus.id)?.bisaSayaVerifikasi, true);
      assert.equal(sebagaiPetugas.get(pribadiPetugas.id)?.bisaSayaVerifikasi, false);
      assert.equal(sebagaiPetugas.get(biasa.id)?.bisaSayaVerifikasi, true);
    }
    // Flag harus sama dengan keputusan assertCanVerify (bulk memakai aturan yang sama).
    const bulk = await svc.service.bulkVerify([milikPengurus.id], s.pengurusAuth);
    assert.equal(bulk.failed, 1);
  });
});
