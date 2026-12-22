/**
 * Tes kunci idempoten setoran (S1, clientRequestId). Berjalan di rumahpilah_test; butuh migrasi
 * 20261205100000_add_waste_transaction_client_request_id. Jalankan lewat pembungkus uji: pnpm run test:idempoten
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { CreateWasteTransactionDto } from './dto/create-waste-transaction.dto';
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

let prisma: PrismaService;
let svc: ReturnType<typeof buildWasteService>;
let notices = 0;

async function scenario() {
  const komunitas = await makeKomunitas(prisma, 0);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const item = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 3000 });
  const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
  const anggotaAuth = authUser(anggotaUser.id, [{ membershipId: anggota.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]);
  const body = (clientRequestId?: string) =>
    ({
      komunitasId: komunitas.id,
      anggotaMembershipId: anggota.id,
      totalWeightKg: 2,
      lines: [{ catalogItemId: item.id, material: 'Bahan uji', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 3000 }],
      ...(clientRequestId ? { clientRequestId } : {})
    }) as never;
  return { komunitas, anggota, petugasAuth, anggotaAuth, body };
}

const key = () => `uji-${randomUUID()}`;
const rows = (komunitasId: string, clientRequestId: string) =>
  prisma.wasteTransaction.findMany({ where: { komunitasId, clientRequestId } });
const earn = (transactionId: string) => prisma.pointsLedgerEntry.count({ where: { transactionId, type: 'EARN' } });

describe('Kunci idempoten setoran (clientRequestId)', () => {
  before(async () => {
    prisma = await createTestPrisma();
    svc = buildWasteService(prisma, { ledgerWrite: false });
    (svc.service as unknown as { notifications: unknown }).notifications = {
      notify: async () => {
        notices += 1;
      }
    };
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('kirim_ulang_sama_satu_baris_tanpa_efek_ganda', async () => {
    const s = await scenario();
    const k = key();
    const a = await svc.service.create(s.body(k), s.petugasAuth);
    trackDeposit(a.id);
    await svc.settle();
    const noticesBefore = notices;
    const b = await svc.service.create(s.body(k), s.petugasAuth);
    await svc.settle();
    assert.equal(b.id, a.id);
    assert.equal(b.status, a.status);
    assert.equal(b.pointsAwarded, a.pointsAwarded);
    assert.ok(a.pointsAwarded > 0);
    assert.equal(b.lines.length, a.lines.length);
    assert.equal((await rows(s.komunitas.id, k)).length, 1);
    assert.equal(await earn(a.id), 1);
    assert.equal(notices, noticesBefore);
  });

  it('bersamaan_Promise_all_satu_baris', async () => {
    const s = await scenario();
    const k = key();
    const hasil = await Promise.all([1, 2, 3, 4].map(() => svc.service.create(s.body(k), s.petugasAuth)));
    await svc.settle();
    const daftar = await rows(s.komunitas.id, k);
    assert.equal(daftar.length, 1);
    trackDeposit(daftar[0].id);
    assert.equal(new Set(hasil.map((h) => h.id)).size, 1);
    assert.equal(await earn(daftar[0].id), 1);
  });

  it('komunitas_berbeda_kunci_sama_dua_baris', async () => {
    const s1 = await scenario();
    const s2 = await scenario();
    const k = key();
    const a = await svc.service.create(s1.body(k), s1.petugasAuth);
    const b = await svc.service.create(s2.body(k), s2.petugasAuth);
    trackDeposit(a.id);
    trackDeposit(b.id);
    await svc.settle();
    assert.notEqual(a.id, b.id);
    assert.equal(await prisma.wasteTransaction.count({ where: { clientRequestId: k } }), 2);
  });

  it('tanpa_kunci_dua_baris_perilaku_lama', async () => {
    const s = await scenario();
    const a = await svc.service.create(s.body(), s.petugasAuth);
    const b = await svc.service.create(s.body(), s.petugasAuth);
    trackDeposit(a.id);
    trackDeposit(b.id);
    await svc.settle();
    assert.notEqual(a.id, b.id);
    const row = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: a.id } });
    assert.equal(row.clientRequestId, null);
  });

  it('setoran_terhapus_dijawab_409_bukan_dibuat_ulang', async () => {
    const s = await scenario();
    const k = key();
    const a = await svc.service.create(s.body(k), s.petugasAuth);
    trackDeposit(a.id);
    await svc.settle();
    await prisma.wasteTransaction.update({ where: { id: a.id }, data: { deletedAt: new Date() } });
    await assert.rejects(svc.service.create(s.body(k), s.petugasAuth), /sudah dihapus/);
    assert.equal((await rows(s.komunitas.id, k)).length, 1);
  });

  it('isi_berubah_dengan_kunci_sama_dijawab_409_berkode_bukan_sukses', async () => {
    const s = await scenario();
    const k = key();
    const a = await svc.service.create(s.body(k), s.petugasAuth);
    trackDeposit(a.id);
    await svc.settle();
    const asli = s.body(k) as unknown as { lines: Record<string, unknown>[] };
    const ditolak = async (ubahan: Record<string, unknown>) =>
      assert.rejects(svc.service.create({ ...asli, ...ubahan } as never, s.petugasAuth), (e: unknown) => {
        assert.ok(e instanceof ConflictException);
        const { data } = e.getResponse() as { data?: unknown };
        assert.deepEqual(data, { code: 'SETORAN_SUDAH_TERCATAT', transactionId: a.id, totalWeightKg: 2 });
        return true;
      });
    await ditolak({ totalWeightKg: 4.5, lines: [{ ...asli.lines[0], qty: 4.5 }] });
    await ditolak({ notes: 'catatan susulan' });
    await ditolak({ weighedAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });
    // Dikirim ulang dengan tanggal timbang yang sama tetap kiriman yang sama. Harga layar tidak ikut dibandingkan.
    const sama = await svc.service.create(
      { ...asli, weighedAt: new Date().toISOString(), lines: [{ ...asli.lines[0], unitPrice: 9999 }] } as never,
      s.petugasAuth
    );
    assert.equal(sama.id, a.id);
    assert.equal((await rows(s.komunitas.id, k)).length, 1);
  });

  it('hak_akses_tetap_diperiksa_sebelum_kunci', async () => {
    const s = await scenario();
    const k = key();
    const a = await svc.service.create(s.body(k), s.petugasAuth);
    trackDeposit(a.id);
    await assert.rejects(svc.service.create(s.body(k), s.anggotaAuth), /bukan petugas atau pencatat/);
  });

  it('lapor_mandiri_kirim_ulang_dan_bersamaan_satu_baris', async () => {
    const s = await scenario();
    const k = key();
    const [a, b] = await Promise.all([
      svc.service.createSelfReport(s.body(k), s.anggotaAuth),
      svc.service.createSelfReport(s.body(k), s.anggotaAuth)
    ]);
    const c = await svc.service.createSelfReport(s.body(k), s.anggotaAuth);
    const daftar = await rows(s.komunitas.id, k);
    assert.equal(daftar.length, 1);
    trackDeposit(daftar[0].id);
    assert.equal(a.id, b.id);
    assert.equal(c.id, a.id);
    assert.equal(c.status, 'SUBMITTED');
  });

  it('validasi_format_kunci', async () => {
    const dasar = { komunitasId: 'k', totalWeightKg: 1, lines: [{ material: 'x', wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 1 }] };
    const galat = async (clientRequestId: unknown) =>
      (await validate(plainToInstance(CreateWasteTransactionDto, { ...dasar, clientRequestId }))).filter(
        (e) => e.property === 'clientRequestId'
      );
    assert.equal((await galat(undefined)).length, 0);
    assert.equal((await galat('abcd1234')).length, 0);
    assert.equal((await galat('A_b-9'.padEnd(64, 'x'))).length, 0);
    assert.ok((await galat('pendek')).length > 0);
    assert.ok((await galat('x'.repeat(65))).length > 0);
    assert.ok((await galat('ada spasi 12345')).length > 0);
    assert.ok((await galat('simbol!@#$%^&*')).length > 0);
    assert.ok((await galat(12345678)).length > 0);
  });
});
