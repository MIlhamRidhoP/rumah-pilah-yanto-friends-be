/**
 * Pengurus tahap 2 (keputusan pemilik 10 Des): batas pencairan, tujuan/data bank Setoran Bank, izin Petugas, pembulatan, sisa,
 * batal dengan alasan + notifikasi, penangguhan komunitas mengunci aksi uang. Berjalan di rumahpilah_test.
 * SAVINGS_LEDGER_WRITE dinyalakan HANYA lewat fakeConfig di tes ini.
 * Jalankan: pnpm test:pengurus-tahap2 (lewat pembungkus uji)
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException, ForbiddenException, HttpException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AuthService } from '../auth/auth.service';
import { PESAN_KOMUNITAS_DITANGGUHKAN } from '../common/komunitas-ditangguhkan';
import { UpdateKomunitasDto } from '../komunitas/dto/update-komunitas.dto';
import { KomunitasService } from '../komunitas/komunitas.service';
import { UploadMediaDto } from '../media/dto/upload-media.dto';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { SavingsService } from '../savings/savings.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  fakeConfig,
  makeDeposit,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';
import { WasteTransactionsService } from '../waste-transactions/waste-transactions.service';
import { CashSettlementsController } from './cash-settlements.controller';
import { CashSettlementsService, RECEIPT_MEDIA_FOLDER, allocateProportionally } from './cash-settlements.service';
import { CancelSettlementDto, ConfirmSettlementDto, PreviewSettlementDto } from './dto/settlement.dto';

type Sent = { userId: string; type: string; title: string; body: string };
let prisma: PrismaService;
let settlements: CashSettlementsService;
let savings: SavingsService;
let komunitasService: KomunitasService;
let verifier: WasteTransactionsService;
const sent: Sent[] = [];
const settlementIds: string[] = [];
const requestIds: string[] = [];
const OWN_URL = `http://uji.local/uploads/${RECEIPT_MEDIA_FOLDER}/123-abc-struk.jpg`;
const notifications = {
  notify: async (userId: string, type: string, title: string, body: string) => {
    sent.push({ userId, type, title, body });
  }
};
const media = { isOwnMediaUrl: (url: string, folder: string) => url.startsWith(`http://uji.local/uploads/${folder}/`) };

/** Salinan PERSIS fungsi lama (Rp 100 tertanam) sebagai pembanding: bawaan baru harus menghasilkan angka identik. */
function allocateLama(total: number, weights: number[]): number[] {
  const R = 100;
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return weights.map(() => 0);
  const units = Math.floor(total / R);
  const exact = weights.map((w) => (units * w) / sum);
  const base = exact.map(Math.floor);
  let remaining = units - base.reduce((a, b) => a + b, 0);
  const order = exact.map((e, i) => ({ i, frac: e - Math.floor(e) })).sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (remaining <= 0) break;
    base[i] += 1;
    remaining -= 1;
  }
  return base.map((u) => u * R);
}

async function scenario(opts: { deposits?: number[]; komunitas?: Record<string, unknown> } = {}) {
  const komunitas = await makeKomunitas(prisma, 0, 'BOTH');
  if (opts.komunitas) await prisma.komunitas.update({ where: { id: komunitas.id }, data: opts.komunitas });
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const depositIds: string[] = [];
  for (const value of opts.deposits ?? []) {
    const d = await makeDeposit(prisma, {
      komunitasId: komunitas.id,
      petugasMembershipId: petugas.id,
      anggotaMembershipId: anggota.id,
      totalValue: value
    });
    await prisma.pointsLedgerEntry.create({
      data: { membershipId: anggota.id, transactionId: d.id, type: 'EARN', points: 10, balanceAfter: 10, description: 'uji' }
    });
    depositIds.push(d.id);
  }
  return {
    komunitas,
    pengurusUser,
    pengurus,
    petugasUser,
    petugas,
    anggotaUser,
    anggota,
    depositIds,
    pengurusAuth: authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]),
    petugasAuth: authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]),
    anggotaAuth: authUser(anggotaUser.id, [{ membershipId: anggota.id, komunitasId: komunitas.id, role: 'ANGGOTA' }])
  };
}
type Skenario = Awaited<ReturnType<typeof scenario>>;

async function confirm(s: Skenario, by: 'pengurus' | 'petugas', extra: Record<string, unknown> = {}, ids = s.depositIds, total = 30000) {
  const per = Math.floor(total / ids.length);
  const r = await settlements.confirm(
    s.komunitas.id,
    { totalReceived: total, items: ids.map((transactionId) => ({ transactionId, finalAmount: per })), ...extra } as never,
    by === 'pengurus' ? s.pengurusAuth : s.petugasAuth
  );
  settlementIds.push(r.id);
  return r;
}

const httpStatus = (e: unknown) => (e instanceof HttpException ? e.getStatus() : null);
async function ditolak(fn: () => Promise<unknown>, status: number, pesan: RegExp | string) {
  await assert.rejects(fn, (e: unknown) => {
    assert.equal(httpStatus(e), status, `status ${httpStatus(e)} bukan ${status}: ${(e as Error).message}`);
    if (typeof pesan === 'string') assert.equal((e as Error).message, pesan);
    else assert.match((e as Error).message, pesan);
    return true;
  });
}

before(async () => {
  prisma = await createTestPrisma();
  savings = new SavingsService(prisma, fakeConfig({ SAVINGS_LEDGER_WRITE: 'true' }), notifications as never);
  const pointsWallet = new PointsWalletService(prisma);
  // verifikator hanya memakai assertCanVerify (tidak menyentuh sakelar); dibangun dengan dependensi nyata seperlunya.
  verifier = new WasteTransactionsService(
    prisma,
    { emit: () => true } as never,
    pointsWallet,
    notifications as never,
    {} as never,
    savings,
    {} as never
  );
  settlements = new CashSettlementsService(prisma, verifier, pointsWallet, notifications as never, media as never);
  const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  komunitasService = new KomunitasService(prisma, auth, notifications as never, null as never);
});
after(async () => {
  await prisma.savingsWithdrawalRequest.deleteMany({ where: { id: { in: requestIds } } });
  await prisma.cashSettlement.deleteMany({ where: { id: { in: settlementIds } } });
  const trx = await prisma.wasteTransaction.findMany({ where: { komunitas: { slug: { startsWith: 'uji-' } } }, select: { id: true } });
  await prisma.pointsLedgerEntry.deleteMany({ where: { transactionId: { in: trx.map((t) => t.id) } } });
  await prisma.notification.deleteMany({ where: { user: { email: { endsWith: '@example.test' } } } }).catch(() => undefined);
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('4. pembulatan', () => {
  it('bawaan_100_identik_dengan_perilaku_lama_pada_banyak_masukan_acak', () => {
    let seed = 12345;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (let n = 0; n < 500; n++) {
      const weights = Array.from({ length: 1 + Math.floor(rnd() * 8) }, () => Math.round(rnd() * 200000) / (rnd() < 0.5 ? 1 : 7));
      const total = 1 + Math.floor(rnd() * 900000);
      assert.deepEqual(allocateProportionally(total, weights), allocateLama(total, weights));
      assert.deepEqual(allocateProportionally(total, weights, 100), allocateLama(total, weights));
    }
    assert.deepEqual(allocateProportionally(10050, [1, 1, 1]), allocateLama(10050, [1, 1, 1]));
  });

  it('nol_tanpa_pembulatan_dan_500_kelipatan_500', () => {
    const w = [3333, 3333, 3334];
    const nol = allocateProportionally(10050, w, 0);
    assert.equal(
      nol.reduce((a, b) => a + b, 0),
      10050,
      'tanpa pembulatan: tidak ada sisa'
    );
    const lima = allocateProportionally(10050, w, 500);
    assert.ok(lima.every((x) => x % 500 === 0));
    assert.equal(
      lima.reduce((a, b) => a + b, 0),
      10000
    );
    const seratus = allocateProportionally(10050, w, 100);
    assert.equal(
      seratus.reduce((a, b) => a + b, 0),
      10000
    );
    assert.deepEqual(allocateProportionally(1000, [0, 0], 500), [0, 0]);
  });

  it('kolom_bawaan_100_dan_pratinjau_komunitas_sama_dengan_fungsi_lama_lalu_0_dan_500_bekerja', async () => {
    const s = await scenario({ deposits: [13333, 6667, 10000] });
    assert.equal(s.komunitas.cashSettlementRounding, 100);
    const values = [13333, 6667, 10000];
    const total = 30050;
    const lama = allocateLama(total, values);
    const p = await settlements.preview(s.komunitas.id, { transactionIds: s.depositIds, totalReceived: total }, s.pengurusAuth);
    assert.deepEqual(
      p.items.map((i) => i.suggestedAmount),
      lama
    );
    assert.equal(p.allocated, 30000);

    await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { cashSettlementRounding: 0 } });
    const p0 = await settlements.preview(s.komunitas.id, { transactionIds: s.depositIds, totalReceived: total }, s.pengurusAuth);
    assert.equal(p0.allocated, total);
    await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { cashSettlementRounding: 500 } });
    const p5 = await settlements.preview(s.komunitas.id, { transactionIds: s.depositIds, totalReceived: total }, s.pengurusAuth);
    assert.ok(p5.items.every((i) => i.suggestedAmount % 500 === 0));
    assert.equal(p5.allocated, 30000);
  });

  it('estimasi_eligible_mengikuti_pembulatan_dan_bawaan_sama_dengan_dulu', async () => {
    const s = await scenario({ deposits: [12345] });
    const lama = Math.round(12345 / 100) * 100;
    assert.equal((await settlements.eligible(s.komunitas.id, s.pengurusAuth))[0].estimatedAmount, lama);
    await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { cashSettlementRounding: 0 } });
    assert.equal((await settlements.eligible(s.komunitas.id, s.pengurusAuth))[0].estimatedAmount, 12345);
    await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { cashSettlementRounding: 500 } });
    assert.equal((await settlements.eligible(s.komunitas.id, s.pengurusAuth))[0].estimatedAmount, 12500);
  });

  it('setoran_bernilai_0_ditandai_nilaiNol_di_eligible_dan_preview_dan_tetap_dapat_bagian_0', async () => {
    const s = await scenario({ deposits: [0, 20000, 10000] });
    const eligible = await settlements.eligible(s.komunitas.id, s.pengurusAuth);
    const byId = new Map(eligible.map((c) => [c.transactionId, c]));
    assert.equal(byId.get(s.depositIds[0])?.nilaiNol, true);
    assert.equal(byId.get(s.depositIds[0])?.estimatedAmount, 0);
    assert.equal(byId.get(s.depositIds[1])?.nilaiNol, false);
    assert.equal(byId.get(s.depositIds[2])?.nilaiNol, false);

    const p = await settlements.preview(s.komunitas.id, { transactionIds: s.depositIds, totalReceived: 30000 }, s.pengurusAuth);
    const item = (i: number) => p.items.find((x) => x.transactionId === s.depositIds[i])!;
    assert.equal(item(0).suggestedAmount, 0);
    assert.equal(item(0).nilaiNol, true);
    assert.equal(item(1).suggestedAmount, 20000);
    assert.equal(item(1).nilaiNol, false);
    assert.equal(p.allocated, 30000);

    // Aturan final >= 1 tetap: bagian 0 ditolak validasi simpan, sampai diisi manual.
    const dto = plainToInstance(ConfirmSettlementDto, {
      totalReceived: 30000,
      items: [{ transactionId: s.depositIds[0], finalAmount: 0 }]
    });
    assert.ok((await validate(dto)).length > 0);
  });

  it('batas_atas_uang_diterima_1_triliun_di_dto_pratinjau_dan_simpan', async () => {
    const ok = { transactionIds: ['a'], totalReceived: 1_000_000_000_000 };
    assert.equal((await validate(plainToInstance(PreviewSettlementDto, ok))).length, 0);
    const lebih = await validate(plainToInstance(PreviewSettlementDto, { ...ok, totalReceived: 1_000_000_000_001 }));
    assert.ok(lebih.some((e) => e.property === 'totalReceived'));
    const item = [{ transactionId: 'a', finalAmount: 1 }];
    assert.equal((await validate(plainToInstance(ConfirmSettlementDto, { totalReceived: 1_000_000_000_000, items: item }))).length, 0);
    const lebihSimpan = await validate(plainToInstance(ConfirmSettlementDto, { totalReceived: 1_000_000_000_001, items: item }));
    assert.ok(lebihSimpan.some((e) => e.property === 'totalReceived'));
  });

  it('setelan_pembulatan_hanya_0_100_500', async () => {
    const bad = plainToInstance(UpdateKomunitasDto, { cashSettlementRounding: 200 });
    assert.ok((await validate(bad)).some((e) => e.property === 'cashSettlementRounding'));
    for (const ok of [0, 100, 500])
      assert.equal((await validate(plainToInstance(UpdateKomunitasDto, { cashSettlementRounding: ok }))).length, 0);
  });
});

describe('5. sisa pembulatan (retained)', () => {
  it('retained_ada_dan_uang_sisa_tidak_masuk_saldo_atau_poin_siapa_pun', async () => {
    const s = await scenario({ deposits: [10000, 10000, 10000] });
    const pointsSebelum = await prisma.pointsLedgerEntry.count({ where: { membershipId: s.anggota.id } });
    const r = await settlements.confirm(
      s.komunitas.id,
      { totalReceived: 30050, items: s.depositIds.map((transactionId) => ({ transactionId, finalAmount: 10000 })) } as never,
      s.pengurusAuth
    );
    settlementIds.push(r.id);
    assert.equal(r.totalReceived, 30050);
    assert.equal(r.totalFinal, 30000);
    assert.equal(r.retained, 50, 'sisa untuk kas komunitas = diterima - dibagi');
    assert.equal(await prisma.savingsLedgerEntry.count({ where: { membershipId: s.anggota.id } }), 0, 'tidak ada baris tabungan dari sisa');
    assert.equal(await prisma.pointsLedgerEntry.count({ where: { membershipId: s.anggota.id } }), pointsSebelum);
    const diBuku = (await settlements.list(s.komunitas.id)).find((e) => e.id === r.id)!;
    assert.equal(diBuku.retained, 50);
  });
});

describe('6. batalkan penyelesaian', () => {
  it('alasan_wajib_1_sampai_300_di_service_dan_dto', async () => {
    const s = await scenario({ deposits: [10000] });
    const r = await confirm(s, 'pengurus', {}, s.depositIds, 10000);
    for (const bad of [undefined, '', '   ', 'x'.repeat(301)]) {
      await assert.rejects(settlements.cancel(s.komunitas.id, r.id, s.pengurusAuth, bad as never), BadRequestException);
    }
    assert.equal((await prisma.cashSettlement.findUniqueOrThrow({ where: { id: r.id } })).status, 'CONFIRMED');
    const dto = (reason: unknown) => validate(plainToInstance(CancelSettlementDto, { reason }));
    const pesan = async (reason: unknown) => (await dto(reason)).flatMap((e) => Object.values(e.constraints ?? {}));
    assert.deepEqual(await pesan(undefined), ['Alasan pembatalan wajib diisi']);
    assert.deepEqual(await pesan(''), ['Alasan pembatalan wajib diisi']);
    assert.deepEqual(await pesan(123), ['Alasan pembatalan wajib diisi']);
    assert.deepEqual(await pesan('x'.repeat(301)), ['Alasan pembatalan maksimal 300 karakter']);
    await assert.rejects(settlements.cancel(s.komunitas.id, r.id, s.pengurusAuth, ''), { message: 'Alasan pembatalan wajib diisi' });
    await assert.rejects(settlements.cancel(s.komunitas.id, r.id, s.pengurusAuth, 'x'.repeat(301)), {
      message: 'Alasan pembatalan maksimal 300 karakter'
    });
    assert.equal((await dto('Salah hitung')).length, 0);
  });

  it('batal_menyimpan_alasan_pelaku_waktu_audit_dan_uang_dikembalikan_seperti_dulu', async () => {
    const s = await scenario({ deposits: [10000, 20000] });
    const r = await confirm(s, 'pengurus', {}, s.depositIds, 30000);
    const sebelum = await prisma.wasteTransaction.findMany({
      where: { id: { in: s.depositIds } },
      select: { cashPaidAmount: true, cashPaidAt: true }
    });
    assert.ok(sebelum.every((t) => t.cashPaidAt !== null));
    const batal = await settlements.cancel(s.komunitas.id, r.id, s.pengurusAuth, '  Salah hitung berat  ');
    assert.equal(batal.status, 'CANCELLED');
    assert.equal(batal.cancelReason, 'Salah hitung berat');
    const row = await prisma.cashSettlement.findUniqueOrThrow({ where: { id: r.id } });
    assert.equal(row.cancelReason, 'Salah hitung berat');
    assert.equal(row.cancelledById, s.pengurusUser.id);
    assert.ok(row.cancelledAt);
    // perilaku uang pembatalan tidak berubah: penanda bayar dicabut
    const sesudah = await prisma.wasteTransaction.findMany({
      where: { id: { in: s.depositIds } },
      select: { cashPaidAmount: true, cashPaidAt: true, cashPaidById: true }
    });
    assert.ok(sesudah.every((t) => t.cashPaidAt === null && t.cashPaidAmount === null && t.cashPaidById === null));
    const audit = await prisma.auditLog.findFirst({ where: { action: 'CASH_SETTLEMENT_CANCELLED', entityId: r.id } });
    assert.deepEqual((audit!.diff as { reason: string }).reason, 'Salah hitung berat');
    await assert.rejects(settlements.cancel(s.komunitas.id, r.id, s.pengurusAuth, 'lagi'), /sudah dibatalkan/);
  });

  it('dua_pembatalan_paralel_satu_sukses_satu_409_poin_dikembalikan_sekali', async () => {
    const s = await scenario({ deposits: [10000, 20000] });
    const r = await confirm(s, 'pengurus', {}, s.depositIds, 30000);
    const items = await prisma.cashSettlementItem.findMany({ where: { settlementId: r.id } });
    const pointsBefore = items.reduce((a, i) => a + (i.pointsBefore ?? 0), 0);
    const hasil = await Promise.allSettled([
      settlements.cancel(s.komunitas.id, r.id, s.pengurusAuth, 'Batal A'),
      settlements.cancel(s.komunitas.id, r.id, s.pengurusAuth, 'Batal B')
    ]);
    assert.equal(hasil.filter((h) => h.status === 'fulfilled').length, 1, 'tepat satu sukses');
    const gagal = hasil.find((h) => h.status === 'rejected') as PromiseRejectedResult;
    assert.ok([400, 409].includes(httpStatus(gagal.reason) ?? 0), `status ${httpStatus(gagal.reason)}`);
    assert.match((gagal.reason as Error).message, /sudah dibatalkan/);
    const earn = await prisma.pointsLedgerEntry.findMany({ where: { membershipId: s.anggota.id, type: 'EARN' } });
    assert.equal(
      earn.reduce((a, e) => a + e.points, 0),
      pointsBefore,
      'poin EARN kembali ke nilai sebelum penyelesaian, sekali saja'
    );
    const all = await prisma.pointsLedgerEntry.findMany({ where: { membershipId: s.anggota.id } });
    const net = all.reduce((a, e) => a + e.points, 0);
    assert.equal(net, pointsBefore, 'saldo bersih tidak dikurangi dua kali');
    const audit = await prisma.auditLog.count({ where: { action: 'CASH_SETTLEMENT_CANCELLED', entityId: r.id } });
    assert.equal(audit, 1);
  });

  it('notifikasi_TRANSACTION_ke_setiap_anggota_terdampak_satu_per_orang_tanpa_pelaku_sendiri', async () => {
    const s = await scenario({ deposits: [10000, 10000] });
    // anggota kedua
    const u2 = await makeUser(prisma);
    const a2 = await makeMembership(prisma, u2.id, s.komunitas.id, 'ANGGOTA');
    const d3 = await makeDeposit(prisma, {
      komunitasId: s.komunitas.id,
      petugasMembershipId: s.petugas.id,
      anggotaMembershipId: a2.id,
      totalValue: 10000
    });
    await prisma.pointsLedgerEntry.create({
      data: { membershipId: a2.id, transactionId: d3.id, type: 'EARN', points: 10, balanceAfter: 10, description: 'uji' }
    });
    // setoran milik pelaku sendiri (Pengurus) ikut penyelesaian: dibuat langsung agar tidak terhalang aturan verifikasi
    const d4 = await makeDeposit(prisma, {
      komunitasId: s.komunitas.id,
      petugasMembershipId: s.petugas.id,
      anggotaMembershipId: s.pengurus.id,
      totalValue: 10000
    });
    const ids = [...s.depositIds, d3.id];
    const r = await confirm(s, 'pengurus', {}, ids, 30000);
    const manual = await prisma.cashSettlement.create({
      data: {
        komunitasId: s.komunitas.id,
        createdById: s.pengurusUser.id,
        totalReceived: 10000,
        items: { create: [{ transactionId: d4.id, suggestedAmount: 10000, finalAmount: 10000 }] }
      }
    });
    settlementIds.push(manual.id);

    sent.length = 0;
    await settlements.cancel(s.komunitas.id, r.id, s.pengurusAuth, 'Bank menolak');
    await new Promise((res) => setImmediate(res));
    const trx = sent.filter((m) => m.type === 'TRANSACTION');
    assert.equal(trx.filter((m) => m.userId === s.anggotaUser.id).length, 1, 'dua setoran satu anggota = satu pesan');
    assert.equal(trx.filter((m) => m.userId === u2.id).length, 1);
    assert.ok(trx.every((m) => /Bank menolak/.test(m.body)));
    // tepat satu notifikasi per anggota terdampak, semuanya TRANSACTION (tanpa POINTS lama)
    assert.equal(sent.filter((m) => m.userId === s.anggotaUser.id).length, 1);
    assert.equal(sent.filter((m) => m.userId === u2.id).length, 1);
    assert.equal(sent.filter((m) => m.title === 'Pembayaran uang setoran dibatalkan').length, 0);
    assert.equal(sent.filter((m) => m.userId === s.pengurusUser.id).length, 0);

    sent.length = 0;
    await settlements.cancel(s.komunitas.id, manual.id, s.pengurusAuth, 'Tes pelaku');
    await new Promise((res) => setImmediate(res));
    assert.equal(sent.filter((m) => m.userId === s.pengurusUser.id).length, 0, 'tanpa notifikasi ke pelaku sendiri');
  });

  it('rincian_menyertakan_kode_anggota_berat_peran_pencatat_nama_pembatal_dan_penanda_terkunci_di_setoran', async () => {
    const s = await scenario({ deposits: [10000, 10000] });
    await prisma.komunitasMembership.update({ where: { id: s.anggota.id }, data: { memberCode: 'A-0042' } });
    await prisma.wasteTransaction.update({
      where: { id: s.depositIds[0] },
      data: { totalWeightKg: 3.5, recordedByMembershipId: s.petugas.id }
    });
    await prisma.wasteTransaction.update({
      where: { id: s.depositIds[1] },
      data: { totalWeightKg: 2, recordedByMembershipId: s.pengurus.id }
    });
    const r = await confirm(s, 'pengurus', {}, s.depositIds, 20000);
    assert.equal(r.cancelledByName, null);
    const i0 = r.items.find((i) => i.transactionId === s.depositIds[0])!;
    const i1 = r.items.find((i) => i.transactionId === s.depositIds[1])!;
    assert.equal(i0.memberCode, 'A-0042');
    assert.equal(i0.totalWeightKg, 3.5);
    assert.equal(i0.recorderRole, 'PETUGAS');
    assert.equal(i1.recorderRole, 'PENGURUS');
    assert.ok(Array.isArray(i0.lineCodes));

    // penanda terkunci: daftar dan detail
    const detail = (await verifier.findOne(s.depositIds[0], s.pengurusAuth)) as unknown as {
      locked: boolean;
      settlement: { id: string; confirmedAt: string } | null;
    };
    assert.equal(detail.locked, true);
    assert.equal(detail.settlement?.id, r.id);
    assert.equal(detail.settlement?.confirmedAt, r.confirmedAt);

    const batal = await settlements.cancel(s.komunitas.id, r.id, s.pengurusAuth, 'Salah');
    assert.equal(batal.cancelledByName, s.pengurusUser.name);
    const sesudah = (await verifier.findOne(s.depositIds[0], s.pengurusAuth)) as unknown as { locked: boolean; settlement: unknown };
    assert.equal(sesudah.locked, false);
    assert.equal(sesudah.settlement, null);
  });

  it('pembatalan_hanya_pengurus_di_rute', () => {
    const roles = Reflect.getMetadata('komunitasRoles', CashSettlementsController.prototype.cancel) as string[];
    assert.deepEqual(roles, ['PENGURUS']);
  });
});

describe('3. izin Petugas mencatat Setoran Bank', () => {
  it('bawaan_true_petugas_boleh_dan_false_petugas_403_pengurus_tetap_boleh', async () => {
    const s = await scenario({ deposits: [10000, 10000] });
    assert.equal(s.komunitas.petugasCanRecordCashSettlement, true);
    await confirm(s, 'petugas', {}, [s.depositIds[0]], 10000);

    await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { petugasCanRecordCashSettlement: false } });
    await ditolak(() => confirm(s, 'petugas', {}, [s.depositIds[1]], 10000), 403, /Petugas tidak diizinkan mencatat Setoran Bank/);
    assert.equal((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: s.depositIds[1] } })).cashPaidAt, null);
    // preview tetap boleh (hanya baca) dan Pengurus boleh membuat
    await settlements.preview(s.komunitas.id, { transactionIds: [s.depositIds[1]], totalReceived: 10000 }, s.petugasAuth);
    await confirm(s, 'pengurus', {}, [s.depositIds[1]], 10000);
  });
});

describe('2 dan 8. tujuan dan data bank', () => {
  it('data_lama_tanpa_field_baru_tetap_jalan_dan_semua_null', async () => {
    const s = await scenario({ deposits: [10000] });
    const r = await confirm(s, 'pengurus', {}, s.depositIds, 10000);
    assert.equal(r.destinationType, null);
    assert.equal(r.destinationName, null);
    assert.equal(r.finalWeightKg, null);
    assert.equal(r.weightDifferenceKg, null);
    assert.equal(r.bankTotalPrice, null);
    assert.equal(r.receiptPhotoUrl, null);
    assert.equal(r.cancelReason, null);
  });

  it('menyimpan_tujuan_berat_akhir_harga_bank_foto_dan_selisih_dihitung', async () => {
    const s = await scenario({ deposits: [10000, 10000] });
    await prisma.wasteTransaction.updateMany({ where: { id: { in: s.depositIds } }, data: { totalWeightKg: 12.5 } });
    const r = await confirm(
      s,
      'petugas',
      {
        destinationType: 'PENGEPUL',
        destinationName: ' Pengepul Maju ',
        finalWeightKg: 24.2,
        bankPricePerKg: 1500,
        bankTotalPrice: 36300,
        receiptPhotoUrl: OWN_URL
      },
      s.depositIds,
      20000
    );
    assert.equal(r.destinationType, 'PENGEPUL');
    assert.equal(r.destinationName, 'Pengepul Maju');
    assert.equal(r.totalWeightKg, 25);
    assert.equal(r.finalWeightKg, 24.2);
    assert.equal(r.weightDifferenceKg, 0.8);
    assert.equal(r.bankPricePerKg, 1500);
    assert.equal(r.bankTotalPrice, 36300);
    assert.equal(r.receiptPhotoUrl, OWN_URL);
  });

  it('foto_dari_luar_penyimpanan_sendiri_dan_nama_tanpa_jenis_ditolak', async () => {
    const s = await scenario({ deposits: [10000, 10000] });
    await ditolak(
      () => confirm(s, 'pengurus', { receiptPhotoUrl: 'https://evil.example/x.jpg' }, [s.depositIds[0]], 10000),
      400,
      /Foto tanda terima/
    );
    await ditolak(() => confirm(s, 'pengurus', { destinationName: 'Tanpa jenis' }, [s.depositIds[0]], 10000), 400, /Jenis tujuan/);
    assert.equal((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: s.depositIds[0] } })).cashPaidAt, null);
  });

  it('dto_memvalidasi_jenis_berat_dan_harga', async () => {
    const base = { totalReceived: 1000, items: [{ transactionId: 'a', finalAmount: 1000 }] };
    const v = (extra: object) => validate(plainToInstance(ConfirmSettlementDto, { ...base, ...extra }));
    assert.equal((await v({})).length, 0);
    assert.equal((await v({ destinationType: 'BANK_INDUK', finalWeightKg: 3.5, bankTotalPrice: 1000 })).length, 0);
    assert.ok((await v({ destinationType: 'LAIN' })).length > 0);
    assert.ok((await v({ finalWeightKg: -1 })).length > 0);
    assert.ok((await v({ bankTotalPrice: -5 })).length > 0);
    assert.ok((await v({ destinationName: 'x'.repeat(101) })).length > 0);
  });

  it('folder_unggah_cash_receipts_dikenal', async () => {
    assert.equal((await validate(plainToInstance(UploadMediaDto, { folder: 'cash-receipts' }))).length, 0);
  });

  it('daftar_tujuan_unik_terbaru_dulu_per_komunitas_tanpa_tabel_baru', async () => {
    const s = await scenario({ deposits: [10000, 10000, 10000, 10000] });
    const lain = await scenario({ deposits: [10000] });
    await confirm(s, 'pengurus', { destinationType: 'BANK_INDUK', destinationName: 'Bank Induk A' }, [s.depositIds[0]], 10000);
    await new Promise((res) => setTimeout(res, 15));
    await confirm(s, 'pengurus', { destinationType: 'PENGEPUL', destinationName: 'Pak Budi' }, [s.depositIds[1]], 10000);
    await new Promise((res) => setTimeout(res, 15));
    await confirm(s, 'pengurus', { destinationType: 'BANK_INDUK', destinationName: 'bank induk a' }, [s.depositIds[2]], 10000);
    await confirm(s, 'pengurus', {}, [s.depositIds[3]], 10000); // tanpa tujuan: tidak masuk daftar
    await confirm(lain, 'pengurus', { destinationType: 'PENGEPUL', destinationName: 'Komunitas Lain' }, lain.depositIds, 10000);

    const list = await settlements.destinations(s.komunitas.id);
    assert.deepEqual(
      list.map((d) => [d.destinationType, d.destinationName]),
      [
        ['BANK_INDUK', 'bank induk a'],
        ['PENGEPUL', 'Pak Budi']
      ]
    );
    const roles = Reflect.getMetadata('komunitasRoles', CashSettlementsController.prototype.destinations) as string[];
    assert.deepEqual([...roles].sort(), ['PENGURUS', 'PETUGAS']);
  });
});

describe('1. batas pencairan', () => {
  async function dengan(batas: { withdrawMinAmount?: number | null; withdrawMaxAmount?: number | null }) {
    const s = await scenario({ komunitas: batas });
    await prisma.$transaction((tx) => savings.appendEntry(tx, { membershipId: s.anggota.id, type: 'SALDO_AWAL', amount: 500000 }));
    return s;
  }

  it('bawaan_null_tanpa_batas_pengajuan_dan_penarikan_langsung', async () => {
    const s = await dengan({});
    assert.equal(s.komunitas.withdrawMinAmount, null);
    assert.equal(s.komunitas.withdrawMaxAmount, null);
    const req = await savings.createWithdrawalRequest(s.anggotaAuth, s.anggota.id, { amount: 1 });
    requestIds.push(req.id);
    await savings.withdraw(s.pengurusAuth, s.anggota.id, { amount: 400000, requestId: randomUUID() });
  });

  it('pengajuan_anggota_dan_penarikan_staf_ditolak_di_bawah_minimal_dan_di_atas_maksimal_dengan_pesan_jelas', async () => {
    const s = await dengan({ withdrawMinAmount: 10000, withdrawMaxAmount: 100000 });
    await ditolak(() => savings.createWithdrawalRequest(s.anggotaAuth, s.anggota.id, { amount: 9999 }), 400, 'Minimal pencairan Rp 10.000');
    await ditolak(
      () => savings.createWithdrawalRequest(s.anggotaAuth, s.anggota.id, { amount: 100001 }),
      400,
      'Maksimal pencairan Rp 100.000 per pengajuan. Diatur Pengurus.'
    );
    await ditolak(
      () => savings.withdraw(s.pengurusAuth, s.anggota.id, { amount: 9999, requestId: randomUUID() }),
      400,
      'Minimal pencairan Rp 10.000'
    );
    await ditolak(
      () => savings.withdraw(s.pengurusAuth, s.anggota.id, { amount: 100001, requestId: randomUUID() }),
      400,
      'Maksimal pencairan Rp 100.000 per pengajuan. Diatur Pengurus.'
    );
    // batas persis boleh
    const a = await savings.createWithdrawalRequest(s.anggotaAuth, s.anggota.id, { amount: 10000 });
    requestIds.push(a.id);
    await savings.withdraw(s.pengurusAuth, s.anggota.id, { amount: 100000, requestId: randomUUID() });
    assert.equal((await savings.getBalance(s.anggota.id)).balance, 400000);
  });

  it('hanya_maksimal_atau_hanya_minimal_bekerja_sendiri', async () => {
    const s = await dengan({ withdrawMaxAmount: 50000 });
    const ok = await savings.createWithdrawalRequest(s.anggotaAuth, s.anggota.id, { amount: 1 });
    requestIds.push(ok.id);
    await ditolak(
      () => savings.createWithdrawalRequest(s.anggotaAuth, s.anggota.id, { amount: 50001 }),
      400,
      /^Maksimal pencairan Rp 50\.000/
    );
  });

  it('patch_komunitas_menyimpan_batas_mencatat_audit_menolak_min_lebih_besar_dari_max_dan_null_membuka_batas', async () => {
    const s = await scenario();
    const k = s.komunitas.id;
    await komunitasService.update(
      k,
      { withdrawMinAmount: 5000, withdrawMaxAmount: 200000, petugasCanRecordCashSettlement: false, cashSettlementRounding: 500 } as never,
      s.pengurusUser.id
    );
    const row = await prisma.komunitas.findUniqueOrThrow({ where: { id: k } });
    assert.deepEqual(
      [row.withdrawMinAmount, row.withdrawMaxAmount, row.petugasCanRecordCashSettlement, row.cashSettlementRounding],
      [5000, 200000, false, 500]
    );
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'KOMUNITAS_STAFF_LIMITS_CHANGED', entityId: k },
      orderBy: { createdAt: 'desc' }
    });
    const diff = audit!.diff as Record<string, { from: unknown; to: unknown }>;
    assert.deepEqual(diff.withdrawMinAmount, { from: null, to: 5000 });
    assert.deepEqual(diff.withdrawMaxAmount, { from: null, to: 200000 });
    assert.deepEqual(diff.petugasCanRecordCashSettlement, { from: true, to: false });
    assert.deepEqual(diff.cashSettlementRounding, { from: 100, to: 500 });

    await assert.rejects(
      komunitasService.update(k, { withdrawMinAmount: 300000 } as never, s.pengurusUser.id),
      /Minimal pencairan tidak boleh lebih besar/
    );
    await assert.rejects(
      komunitasService.update(k, { withdrawMaxAmount: 1000 } as never, s.pengurusUser.id),
      /Minimal pencairan tidak boleh lebih besar/
    );
    await komunitasService.update(k, { withdrawMinAmount: null, withdrawMaxAmount: null } as never, s.pengurusUser.id);
    const buka = await prisma.komunitas.findUniqueOrThrow({ where: { id: k } });
    assert.equal(buka.withdrawMinAmount, null);
    assert.equal(buka.withdrawMaxAmount, null);

    const dto = (x: object) => validate(plainToInstance(UpdateKomunitasDto, x));
    assert.equal((await dto({ withdrawMinAmount: null, withdrawMaxAmount: null })).length, 0);
    assert.ok((await dto({ withdrawMinAmount: 0 })).length > 0);
    assert.ok((await dto({ withdrawMaxAmount: 1.5 })).length > 0);
  });

  it('get_komunitas_terlihat_sesuai_peran', async () => {
    const s = await scenario({ komunitas: { withdrawMinAmount: 5000, withdrawMaxAmount: 90000 } });
    const k = s.komunitas.id;
    const anggota = (await komunitasService.findOneForViewer(k, s.anggotaAuth)) as Record<string, unknown>;
    assert.equal(anggota.withdrawMinAmount, 5000);
    assert.equal(anggota.withdrawMaxAmount, 90000);
    assert.equal('petugasCanRecordCashSettlement' in anggota, false);
    assert.equal('cashSettlementRounding' in anggota, false);
    const petugas = (await komunitasService.findOneForViewer(k, s.petugasAuth)) as Record<string, unknown>;
    assert.equal(petugas.petugasCanRecordCashSettlement, true);
    assert.equal('cashSettlementRounding' in petugas, false);
    const pengurus = (await komunitasService.findOneForViewer(k, s.pengurusAuth)) as Record<string, unknown>;
    assert.equal(pengurus.petugasCanRecordCashSettlement, true);
    assert.equal(pengurus.cashSettlementRounding, 100);
    assert.equal(pengurus.withdrawMaxAmount, 90000);
  });

  it('pengingat_setoran_bank_bawaan_14_terlihat_staf_bukan_anggota_dan_patch_beraudit', async () => {
    const s = await scenario();
    const k = s.komunitas.id;
    assert.equal(s.komunitas.cashSettlementReminderDays, 14);
    const anggota = (await komunitasService.findOneForViewer(k, s.anggotaAuth)) as Record<string, unknown>;
    assert.equal('cashSettlementReminderDays' in anggota, false);
    const petugas = (await komunitasService.findOneForViewer(k, s.petugasAuth)) as Record<string, unknown>;
    assert.equal(petugas.cashSettlementReminderDays, 14);
    const pengurus = (await komunitasService.findOneForViewer(k, s.pengurusAuth)) as Record<string, unknown>;
    assert.equal(pengurus.cashSettlementReminderDays, 14);

    await komunitasService.update(k, { cashSettlementReminderDays: 30 } as never, s.pengurusUser.id);
    assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: k } })).cashSettlementReminderDays, 30);
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'KOMUNITAS_STAFF_LIMITS_CHANGED', entityId: k },
      orderBy: { createdAt: 'desc' }
    });
    assert.deepEqual((audit!.diff as Record<string, unknown>).cashSettlementReminderDays, { from: 14, to: 30 });

    const dto = (x: object) => validate(plainToInstance(UpdateKomunitasDto, x));
    for (const ok of [1, 14, 90]) assert.equal((await dto({ cashSettlementReminderDays: ok })).length, 0);
    for (const bad of [0, 91, 1.5, -3]) assert.ok((await dto({ cashSettlementReminderDays: bad })).length > 0);
  });
});

describe('7. komunitas ditangguhkan mengunci aksi uang', () => {
  it('semua_jalur_uang_ditolak_423_dengan_pesan_baca_tetap_boleh_dan_pulih_setelah_dibuka', async () => {
    const s = await scenario({ deposits: [10000, 10000] });
    await prisma.$transaction((tx) => savings.appendEntry(tx, { membershipId: s.anggota.id, type: 'SALDO_AWAL', amount: 300000 }));
    const pending = await savings.createWithdrawalRequest(s.anggotaAuth, s.anggota.id, { amount: 20000 });
    const pending2 = await savings.createWithdrawalRequest(s.anggotaAuth, s.anggota.id, { amount: 10000 });
    requestIds.push(pending.id, pending2.id);
    const aktif = await confirm(s, 'pengurus', {}, [s.depositIds[0]], 10000);

    await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { suspendedAt: new Date() } });
    const P = PESAN_KOMUNITAS_DITANGGUHKAN;
    assert.equal(P, 'Komunitas sedang ditangguhkan. Aksi uang dikunci sampai ditinjau Admin.');
    await ditolak(() => savings.createWithdrawalRequest(s.anggotaAuth, s.anggota.id, { amount: 5000 }), 423, P);
    await ditolak(() => savings.resolveWithdrawalRequest(s.pengurusAuth, pending.id, { status: 'APPROVED' }), 423, P);
    await ditolak(() => savings.resolveWithdrawalRequest(s.pengurusAuth, pending2.id, { status: 'REJECTED', reason: 'x' }), 423, P);
    await ditolak(() => savings.withdraw(s.pengurusAuth, s.anggota.id, { amount: 5000, requestId: randomUUID() }), 423, P);
    await ditolak(() => confirm(s, 'pengurus', {}, [s.depositIds[1]], 10000), 423, P);
    await ditolak(() => settlements.cancel(s.komunitas.id, aktif.id, s.pengurusAuth, 'tes'), 423, P);

    // tidak ada efek samping
    assert.equal((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: s.depositIds[1] } })).cashPaidAt, null);
    assert.equal((await prisma.cashSettlement.findUniqueOrThrow({ where: { id: aktif.id } })).status, 'CONFIRMED');
    assert.equal((await prisma.savingsWithdrawalRequest.findUniqueOrThrow({ where: { id: pending.id } })).status, 'PENDING');
    assert.equal((await savings.getBalance(s.anggota.id)).balance, 300000);

    // baca tetap boleh
    await savings.listKomunitasWithdrawalRequests(s.pengurusAuth, s.komunitas.id);
    await savings.listMemberWithdrawalRequests(s.anggota.id);
    await settlements.list(s.komunitas.id);
    await settlements.destinations(s.komunitas.id);
    await settlements.eligible(s.komunitas.id, s.pengurusAuth);

    // dibuka kembali: aksi jalan lagi
    await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { suspendedAt: null } });
    await savings.resolveWithdrawalRequest(s.pengurusAuth, pending.id, { status: 'APPROVED' });
    await settlements.cancel(s.komunitas.id, aktif.id, s.pengurusAuth, 'Setelah dibuka');
  });

  it('pelanggaran_peran_tetap_403_dan_bukan_423_pada_komunitas_normal', async () => {
    const s = await scenario({ deposits: [10000] });
    await assert.rejects(savings.resolveWithdrawalRequest(s.anggotaAuth, 'tidak-ada', { status: 'REJECTED' }), /tidak ditemukan/);
    await assert.rejects(
      settlements.cancel(s.komunitas.id, 'tidak-ada', s.pengurusAuth, 'alasan'),
      (e: unknown) => e instanceof Error && !(e instanceof ForbiddenException) && httpStatus(e) === 404
    );
  });
});

describe('8. detail dan paginasi daftar penyelesaian', () => {
  it('detail_sama_dengan_item_daftar_404_komunitas_lain_dan_rute_hanya_pengurus_petugas', async () => {
    const s = await scenario({ deposits: [10000] });
    const lain = await scenario({ deposits: [] });
    const r = await confirm(s, 'pengurus', {}, s.depositIds, 10000);
    const detail = await settlements.detail(s.komunitas.id, r.id);
    const daftar = await settlements.list(s.komunitas.id);
    assert.deepEqual(
      detail,
      daftar.find((x) => x.id === r.id)
    );
    await ditolak(() => settlements.detail(lain.komunitas.id, r.id), 404, 'Penyelesaian tidak ditemukan');
    await ditolak(() => settlements.detail(s.komunitas.id, 'tidak-ada'), 404, 'Penyelesaian tidak ditemukan');
    const roles = Reflect.getMetadata('komunitasRoles', CashSettlementsController.prototype.detail) as string[];
    assert.deepEqual([...roles].sort(), ['PENGURUS', 'PETUGAS']);
    assert.ok(!roles.includes('ANGGOTA'), 'Anggota tidak boleh (403 oleh KomunitasRoleGuard)');
  });

  it('paginasi_kursor_dua_halaman_urutan_stabil_tanpa_duplikat', async () => {
    const s = await scenario({ deposits: [10000, 10000, 10000] });
    const ids: string[] = [];
    for (const d of s.depositIds) ids.push((await confirm(s, 'pengurus', {}, [d], 10000)).id);
    const semua = await settlements.list(s.komunitas.id);
    assert.equal(semua.length, 3);
    const h1 = await settlements.listPage(s.komunitas.id, undefined, 2);
    assert.equal(h1.items.length, 2);
    assert.ok(h1.nextCursor);
    const h2 = await settlements.listPage(s.komunitas.id, h1.nextCursor!, 2);
    assert.equal(h2.items.length, 1);
    assert.equal(h2.nextCursor, null);
    assert.deepEqual(
      [...h1.items, ...h2.items].map((x) => x.id),
      semua.map((x) => x.id)
    );
    assert.equal(new Set([...h1.items, ...h2.items].map((x) => x.id)).size, 3);
  });

  it('query_limit_cursor_divalidasi', async () => {
    const { ListSettlementsQueryDto } = await import('./dto/settlement.dto');
    const q = (x: object) => validate(plainToInstance(ListSettlementsQueryDto, x));
    assert.equal((await q({})).length, 0);
    assert.equal((await q({ limit: '20', cursor: 'abc' })).length, 0);
    for (const bad of ['0', '101', '1.5', 'x']) assert.ok((await q({ limit: bad })).length > 0, bad);
  });
});
