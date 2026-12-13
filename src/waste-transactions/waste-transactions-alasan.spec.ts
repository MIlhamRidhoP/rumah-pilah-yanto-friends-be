/**
 * Tes alasan hapus (`deleteReason`) dan alasan tolak (`rejectionReason`) setoran. Berjalan di rumahpilah_test;
 * data dibuat dan dibersihkan sendiri. Jalankan: pnpm run test:alasan (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { DeleteWasteTransactionDto } from './dto/delete-waste-transaction.dto';
import { WasteTransactionsRingkasanService } from './waste-transactions-ringkasan.service';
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
const adminUserIds: string[] = [];
const notices: { title: string; body: string }[] = [];

async function scenario(kecamatan?: string) {
  const komunitas = await makeKomunitas(prisma, 0);
  if (kecamatan) await prisma.komunitas.update({ where: { id: komunitas.id }, data: { kecamatan } });
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const item = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 14300 });
  const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  const deposit = (qty: number, status: 'SUBMITTED' | 'VERIFIED' = 'SUBMITTED') =>
    makeDepositWithLines(prisma, {
      komunitasId: komunitas.id,
      petugasMembershipId: petugas.id,
      anggotaMembershipId: anggota.id,
      status,
      lines: [{ catalogItemId: item.id, qty, unitPrice: 14300 }]
    });
  return { komunitas, anggota, pengurusAuth, deposit };
}

async function makeAdmin(regionScope: string, role: 'REGIONAL_ADMIN' | 'SUPER_ADMIN' = 'REGIONAL_ADMIN') {
  const u = await makeUser(prisma);
  adminUserIds.push(u.id);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role, ...(role === 'REGIONAL_ADMIN' ? { regionScope } : {}) } });
  return authUser(u.id, [], role);
}

const stored = (id: string) => prisma.wasteTransaction.findUniqueOrThrow({ where: { id } });
const deleteLog = (id: string) =>
  prisma.auditLog.findFirstOrThrow({ where: { entityType: 'WasteTransaction', entityId: id, action: 'WASTE_TRANSACTION_DELETED' } });

describe('Alasan hapus dan alasan tolak setoran', () => {
  before(async () => {
    prisma = await createTestPrisma();
    svc = buildWasteService(prisma, { ledgerWrite: false });
    (svc.service as unknown as { notifications: unknown }).notifications = {
      notify: async (_u: string, _t: string, title: string, body: string) => {
        notices.push({ title, body });
      }
    };
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.user.deleteMany({ where: { id: { in: adminUserIds } } });
    await prisma.$disconnect();
  });

  it('hapus_dengan_alasan_tersimpan_di_kolom_dan_auditlog_dan_notifikasi', async () => {
    const s = await scenario();
    const d = await s.deposit(2);
    notices.length = 0;
    await svc.service.remove(d.id, s.pengurusAuth, '  Salah timbang  ');
    const row = await stored(d.id);
    assert.ok(row.deletedAt);
    assert.equal(row.deleteReason, 'Salah timbang');
    const log = await deleteLog(d.id);
    assert.equal((log.diff as { reason?: string }).reason, 'Salah timbang');
    assert.equal(log.komunitasId, row.komunitasId, 'AuditLog hapus setoran memuat komunitasId');
    assert.ok(log.komunitasId);
    await new Promise((r) => setImmediate(r));
    const n = notices.find((x) => x.title === 'Setoran dihapus');
    assert.ok(n, 'notifikasi terkirim');
    assert.match(n.body, /Alasan: Salah timbang/);
  });

  it('hapus_tanpa_alasan_tetap_bisa', async () => {
    const s = await scenario();
    const d = await s.deposit(2);
    notices.length = 0;
    await svc.service.remove(d.id, s.pengurusAuth);
    const row = await stored(d.id);
    assert.ok(row.deletedAt);
    assert.equal(row.deleteReason, null);
    assert.equal((await deleteLog(d.id)).diff && ((await deleteLog(d.id)).diff as { reason?: unknown }).reason, null);
    await new Promise((r) => setImmediate(r));
    const n = notices.find((x) => x.title === 'Setoran dihapus');
    assert.ok(n);
    assert.doesNotMatch(n.body, /Alasan:/);
  });

  it('hapus_alasan_kosong_spasi_dianggap_tanpa_alasan', async () => {
    const s = await scenario();
    const d = await s.deposit(1);
    await svc.service.remove(d.id, s.pengurusAuth, '   ');
    assert.equal((await stored(d.id)).deleteReason, null);
  });

  it('dto_alasan_lebih_300_ditolak_dan_300_diterima_dan_dipangkas', async () => {
    const tooLong = plainToInstance(DeleteWasteTransactionDto, { reason: 'a'.repeat(301) });
    const errs = await validate(tooLong);
    assert.equal(errs.length, 1);
    assert.match(Object.values(errs[0].constraints ?? {}).join(' '), /300/);
    assert.equal((await validate(plainToInstance(DeleteWasteTransactionDto, { reason: 'a'.repeat(300) }))).length, 0);
    assert.equal((await validate(plainToInstance(DeleteWasteTransactionDto, {}))).length, 0);
    const trimmed = plainToInstance(DeleteWasteTransactionDto, { reason: `  ${'a'.repeat(300)}  ` });
    assert.equal(trimmed.reason?.length, 300);
    assert.equal((await validate(trimmed)).length, 0);
    assert.ok((await validate(plainToInstance(DeleteWasteTransactionDto, { reason: 123 }))).length > 0);
  });

  it('tolak_mengisi_rejectionReason_dan_metadata_rejection_dan_respons_memuatnya', async () => {
    const s = await scenario();
    const d = await s.deposit(2);
    const res = await svc.service.updateStatus(d.id, 'REJECTED', s.pengurusAuth, '  Foto buram  ');
    const row = await stored(d.id);
    assert.equal(row.status, 'REJECTED');
    assert.equal(row.rejectionReason, 'Foto buram');
    assert.equal((row.metadata as { rejection: { reason: string } }).rejection.reason, 'Foto buram');
    assert.equal(res.rejectionReason, 'Foto buram');
    assert.equal(res.deleteReason, null);
    assert.ok(res.metadata && (res.metadata as { rejection?: unknown }).rejection, 'metadata.rejection tetap ada');
    const one = await svc.service.findOne(d.id, s.pengurusAuth);
    assert.equal(one.rejectionReason, 'Foto buram');
    assert.equal(one.deleteReason, null);
    const list = await svc.service.findMany({ komunitasId: s.komunitas.id } as never, s.pengurusAuth);
    assert.equal(list.items.find((i) => i.id === d.id)?.rejectionReason, 'Foto buram');
  });

  it('verifikasi_tidak_mengisi_rejectionReason', async () => {
    const s = await scenario();
    const d = await s.deposit(2);
    await svc.service.updateStatus(d.id, 'VERIFIED', s.pengurusAuth);
    await svc.settle();
    assert.equal((await stored(d.id)).rejectionReason, null);
  });

  it('tolak_tanpa_alasan_tetap_ditolak_400', async () => {
    const s = await scenario();
    const d = await s.deposit(2);
    await assert.rejects(svc.service.updateStatus(d.id, 'REJECTED', s.pengurusAuth, ' '), BadRequestException);
    assert.equal((await stored(d.id)).status, 'SUBMITTED');
  });

  it('csv_alasan_tolak_pakai_kolom_lalu_cadangan_metadata', async () => {
    const s = await scenario();
    const baru = await s.deposit(1);
    await svc.service.updateStatus(baru.id, 'REJECTED', s.pengurusAuth, 'Alasan kolom');
    // Data lama: hanya metadata.rejection, tanpa kolom.
    const lama = await s.deposit(1);
    await prisma.wasteTransaction.update({
      where: { id: lama.id },
      data: { status: 'REJECTED', metadata: { rejection: { reason: 'Alasan metadata' } } }
    });
    const ringkasan = new WasteTransactionsRingkasanService(prisma);
    const admin = await makeAdmin('Uji', 'SUPER_ADMIN');
    const { csv } = await ringkasan.exportCsv({ komunitasId: s.komunitas.id } as never, admin);
    assert.match(csv, /Alasan kolom/);
    assert.match(csv, /Alasan metadata/);
  });

  it('pagar_wilayah_dan_aturan_minus_tetap_berlaku', async () => {
    const s = await scenario('Antapani');
    const d = await s.deposit(2);
    const luar = await makeAdmin('Coblong');
    await assert.rejects(svc.service.remove(d.id, luar, 'x'), ForbiddenException);
    await assert.rejects(svc.service.updateStatus(d.id, 'REJECTED', luar, 'x'), ForbiddenException);
    const row = await stored(d.id);
    assert.equal(row.deletedAt, null);
    assert.equal(row.deleteReason, null);
    assert.equal(row.rejectionReason, null);

    // Aturan minus: hapus setoran terverifikasi yang poinnya sudah dipakai ditolak; alasan tidak tersimpan.
    const v = await s.deposit(2);
    await svc.service.updateStatus(v.id, 'VERIFIED', s.pengurusAuth);
    await svc.settle();
    const earned = await prisma.pointsLedgerEntry.aggregate({ where: { membershipId: s.anggota.id }, _sum: { points: true } });
    assert.ok((earned._sum.points ?? 0) > 0, 'prasyarat: poin didapat');
    await new PointsWalletService(prisma).deductPoints(s.anggota.id, earned._sum.points!, 'uji tukar poin');
    await assert.rejects(svc.service.remove(v.id, s.pengurusAuth, 'coba'), /Poin tidak boleh minus/);
    const after = await stored(v.id);
    assert.equal(after.deletedAt, null);
    assert.equal(after.deleteReason, null);
  });
});
