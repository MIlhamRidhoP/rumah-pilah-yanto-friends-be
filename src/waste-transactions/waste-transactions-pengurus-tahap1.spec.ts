/**
 * Pengurus tahap 1 (keputusan pemilik 10 Des 2026): antrean gabungan, batas koreksi Pengurus, persetujuan wajib Pengurus lain,
 * larangan hapus setoran, setelan komunitas baru, dan notifikasi ke anggota. Berjalan di rumahpilah_test; butuh migrasi
 * 20261210120000_pengurus_tahap1. Jalankan lewat pembungkus uji: pnpm run test:pengurus-tahap1
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PointRulesService, depositPoints } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import { SavingsService } from '../savings/savings.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { AntreanService } from '../komunitas/antrean.service';
import { UpdateKomunitasDto } from '../komunitas/dto/update-komunitas.dto';
import { CorrectionRequestsService } from '../correction-requests/correction-requests.service';
import { WasteTransactionsService } from './waste-transactions.service';
import {
  authUser,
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
let waste: WasteTransactionsService;
let settle: () => Promise<unknown>;
let requests: CorrectionRequestsService;
let antrean: AntreanService;
let komunitasService: KomunitasService;
type Sent = { userId: string; type: string; title: string; metadata?: Record<string, unknown> };
const sent: Sent[] = [];
const flush = () => new Promise((resolve) => setImmediate(resolve));
const requestIds: string[] = [];
const komunitasIds: string[] = [];
const withdrawalIds: string[] = [];
const settlementIds: string[] = [];

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000);
const rejects = (p: Promise<unknown>, cls: new (...a: never[]) => Error, re?: RegExp) =>
  assert.rejects(p, (e: Error) => e instanceof cls && (!re || re.test(e.message)));

async function scenario(opts: { reward?: 'POINTS' | 'RUPIAH' | 'BOTH'; extraPengurus?: boolean; setting?: Record<string, unknown> } = {}) {
  const komunitas = await makeKomunitas(prisma, 0, opts.reward ?? 'BOTH');
  komunitasIds.push(komunitas.id);
  if (opts.setting) await prisma.komunitas.update({ where: { id: komunitas.id }, data: opts.setting });
  const mk = async (role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS') => {
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, komunitas.id, role);
    return { u, m, auth: authUser(u.id, [{ membershipId: m.id, komunitasId: komunitas.id, role }]) };
  };
  const anggota = await mk('ANGGOTA');
  const petugas = await mk('PETUGAS');
  const pengurus = await mk('PENGURUS');
  const pengurus2 = opts.extraPengurus ? await mk('PENGURUS') : null;
  const itemA = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 3000 });
  const itemB = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 9900 });
  const dep = (status: 'SUBMITTED' | 'VERIFIED' = 'SUBMITTED', weighedAt: Date | null = null, owner = anggota) =>
    makeDepositWithLines(prisma, {
      komunitasId: komunitas.id,
      petugasMembershipId: petugas.m.id,
      anggotaMembershipId: owner.m.id,
      status,
      weighedAt,
      lines: [{ catalogItemId: itemA.id, qty: 2, unitPrice: 3000 }]
    });
  const verified = async (weighedAt: Date | null = null) => {
    const d = await dep('SUBMITTED', weighedAt);
    await waste.updateStatus(d.id, 'VERIFIED', pengurus.auth);
    await settle();
    return d;
  };
  const corr = (item = itemB, qty = 1) => ({
    totalWeightKg: qty,
    lines: [{ catalogItemId: item.id, material: 'Bahan uji', wasteType: 'PLASTIK' as const, qty, uom: 'KG' as const, unitPrice: 9900 }]
  });
  return { komunitas, anggota, petugas, pengurus, pengurus2, itemA, itemB, dep, verified, corr };
}

describe('Pengurus tahap 1', () => {
  before(async () => {
    prisma = await createTestPrisma();
    const emitter = new EventEmitter2();
    const pointsWallet = new PointsWalletService(prisma);
    const pending: Promise<unknown>[] = [];
    emitter.on('points.earn', (payload) => pending.push(pointsWallet.handlePointsEarn(payload)));
    settle = () => Promise.all(pending.splice(0));
    const notifications = {
      notify: async (userId: string, type: string, title: string, _body: string, metadata?: Record<string, unknown>) => {
        sent.push({ userId, type, title, metadata });
      }
    };
    waste = new WasteTransactionsService(
      prisma,
      emitter,
      pointsWallet,
      notifications as never,
      new PointRulesService(prisma),
      new SavingsService(prisma, fakeConfig({})),
      new WasteCatalogService(prisma)
    );
    requests = new CorrectionRequestsService(prisma, waste, notifications as never);
    antrean = new AntreanService(prisma);
    const authStub = { assertStillGlobalAdmin: async () => undefined, invalidateSessions: async () => undefined } as unknown as AuthService;
    komunitasService = new KomunitasService(prisma, authStub, new NotificationsService(prisma), new WasteCatalogService(prisma));
  });
  after(async () => {
    await prisma.cashSettlement.deleteMany({ where: { id: { in: settlementIds } } });
    await prisma.savingsWithdrawalRequest.deleteMany({ where: { id: { in: withdrawalIds } } });
    await prisma.wasteTransactionCorrectionRequest.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    await prisma.auditLog.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    await prisma.pointsLedgerEntry.deleteMany({ where: { membership: { komunitasId: { in: komunitasIds } } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  describe('1. setelan komunitas baru', () => {
    it('bawaan_365_false_true_bisa_diubah_pengurus_dengan_audit_dan_batas_validasi', async () => {
      const s = await scenario();
      const before = (await komunitasService.findOneForViewer(s.komunitas.id, s.pengurus.auth)) as Record<string, unknown>;
      assert.equal(before.pengurusCorrectionLimitDays, 365);
      assert.equal(before.pengurusCorrectionNeedsApproval, false);
      assert.equal(before.pengurusCanDeleteDeposits, true);
      const dto = plainToInstance(UpdateKomunitasDto, {
        pengurusCorrectionLimitDays: 30,
        pengurusCorrectionNeedsApproval: true,
        pengurusCanDeleteDeposits: false
      });
      assert.equal((await validate(dto)).length, 0);
      await komunitasService.update(s.komunitas.id, dto, s.pengurus.u.id);
      const after2 = (await komunitasService.findOneForViewer(s.komunitas.id, s.pengurus.auth)) as Record<string, unknown>;
      assert.equal(after2.pengurusCorrectionLimitDays, 30);
      assert.equal(after2.pengurusCorrectionNeedsApproval, true);
      assert.equal(after2.pengurusCanDeleteDeposits, false);
      const log = await prisma.auditLog.findFirst({
        where: { komunitasId: s.komunitas.id, action: 'KOMUNITAS_STAFF_LIMITS_CHANGED' },
        orderBy: { createdAt: 'desc' }
      });
      const diff = log?.diff as Record<string, unknown>;
      assert.deepEqual(diff.pengurusCorrectionLimitDays, { from: 365, to: 30 });
      assert.deepEqual(diff.pengurusCorrectionNeedsApproval, { from: false, to: true });
      assert.deepEqual(diff.pengurusCanDeleteDeposits, { from: true, to: false });
      for (const bad of [
        { pengurusCorrectionLimitDays: 0 },
        { pengurusCorrectionLimitDays: 366 },
        { pengurusCorrectionLimitDays: 1.5 },
        { pengurusCorrectionNeedsApproval: 'ya' }
      ]) {
        assert.ok((await validate(plainToInstance(UpdateKomunitasDto, bad))).length > 0, JSON.stringify(bad));
      }
    });
  });

  describe('2. antrean gabungan', () => {
    it('memuat_empat_jenis_urut_tertua_dulu_filter_limit_dan_bendera', async () => {
      const s = await scenario();
      // Setoran 1 (tertua) atas nama Pengurus sendiri, sudah dicek lalu berubah; setoran 2 biasa.
      const d1 = await s.dep('SUBMITTED', daysAgo(1), s.pengurus);
      // Tanggal timbang hari ini eksplisit: tanpa ini kunci sesi d2 = tanggal createdAt (5 jam lalu), yang antara 00.00-05.00 WIB
      // jatuh ke sesi kemarin yang sudah dicek, sehingga bendera berubahSetelahDicek ikut menyala (tes bergantung jam).
      const d2 = await s.dep('SUBMITTED', new Date(), s.anggota);
      await prisma.wasteTransaction.update({ where: { id: d1.id }, data: { createdAt: hoursAgo(50) } });
      await prisma.wasteTransaction.update({ where: { id: d2.id }, data: { createdAt: hoursAgo(5) } });
      const d1Date = daysAgo(1).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
      await prisma.weighSessionCheck.create({
        data: {
          komunitasId: s.komunitas.id,
          sessionDate: new Date(`${d1Date}T00:00:00.000Z`),
          checkedById: s.pengurus.u.id,
          checkedAt: hoursAgo(40)
        }
      });
      await prisma.wasteTransaction.update({ where: { id: d1.id }, data: { notes: 'diubah setelah dicek' } });
      const wr = await prisma.savingsWithdrawalRequest.create({
        data: {
          membershipId: s.anggota.m.id,
          komunitasId: s.komunitas.id,
          amount: 25000,
          requestedById: s.anggota.u.id,
          createdAt: hoursAgo(30)
        }
      });
      withdrawalIds.push(wr.id);
      const wrDone = await prisma.savingsWithdrawalRequest.create({
        data: { membershipId: s.anggota.m.id, komunitasId: s.komunitas.id, amount: 1000, requestedById: s.anggota.u.id, status: 'REJECTED' }
      });
      withdrawalIds.push(wrDone.id);
      const joiner = await makeUser(prisma);
      await prisma.komunitasJoinRequest.create({ data: { userId: joiner.id, komunitasId: s.komunitas.id, requestedAt: hoursAgo(10) } });
      const done = await makeUser(prisma);
      await prisma.komunitasJoinRequest.create({ data: { userId: done.id, komunitasId: s.komunitas.id, status: 'APPROVED' } });
      const vd = await s.verified();
      const cr = await prisma.wasteTransactionCorrectionRequest.create({
        data: {
          wasteTransactionId: vd.id,
          komunitasId: s.komunitas.id,
          requestedById: s.petugas.u.id,
          payload: s.corr() as never,
          reason: 'Salah timbang',
          createdAt: hoursAgo(20)
        }
      });
      requestIds.push(cr.id);
      // Setoran VERIFIED di atas dan setoran DIHAPUS tidak boleh masuk.
      const gone = await s.dep('SUBMITTED');
      await prisma.wasteTransaction.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });

      const res = await antrean.get(s.komunitas.id, {}, s.pengurus.auth);
      assert.deepEqual(res.counts, { setoran: 2, pencairan: 1, bergabung: 1, koreksi: 1, total: 5 });
      assert.equal(res.pencairanAktif, true);
      assert.deepEqual(
        res.items.map((i) => i.kind),
        ['SETORAN', 'PENCAIRAN', 'KOREKSI', 'BERGABUNG', 'SETORAN']
      );
      const times = res.items.map((i) => new Date(i.createdAt).getTime());
      assert.deepEqual(
        [...times].sort((a, b) => a - b),
        times
      );
      assert.equal(res.oldestCreatedAt, res.items[0].createdAt);
      assert.ok(res.items[0].ageHours >= 49 && res.items[0].ageHours <= 51);
      assert.equal(res.items[0].title, s.pengurus.u.name);
      assert.deepEqual(res.items[0].flags, { atasNamaPengurus: true, berubahSetelahDicek: true });
      assert.equal(res.items[0].amount, 6000);
      assert.match(res.items[0].subtitle, /Plastik/);
      assert.equal(res.items[1].amount, 25000);
      assert.equal(res.items[1].title, s.anggota.u.name);
      assert.equal(res.items[2].title, s.petugas.u.name);
      assert.equal(res.items[2].subtitle, 'Salah timbang');
      assert.equal(res.items[3].title, joiner.name);
      assert.deepEqual(res.items[4].flags, {});

      const only = await antrean.get(s.komunitas.id, { kind: 'PENCAIRAN' }, s.pengurus.auth);
      assert.deepEqual(
        only.items.map((i) => i.kind),
        ['PENCAIRAN']
      );
      assert.equal(only.counts.total, 5, 'hitungan tidak ikut filter');
      const limited = await antrean.get(s.komunitas.id, { limit: 2 }, s.pengurus.auth);
      assert.equal(limited.items.length, 2);
      assert.equal(limited.counts.total, 5);
      await rejects(antrean.get(s.komunitas.id, { kind: 'LAIN' }, s.pengurus.auth), BadRequestException);
    });

    it('mode_Poin_saja_pencairan_nol_dan_setoran_tanpa_rupiah', async () => {
      const s = await scenario({ reward: 'POINTS' });
      await s.dep('SUBMITTED');
      const wr = await prisma.savingsWithdrawalRequest.create({
        data: { membershipId: s.anggota.m.id, komunitasId: s.komunitas.id, amount: 5000, requestedById: s.anggota.u.id }
      });
      withdrawalIds.push(wr.id);
      const res = await antrean.get(s.komunitas.id, {}, s.pengurus.auth);
      assert.equal(res.pencairanAktif, false);
      assert.equal(res.counts.pencairan, 0);
      assert.deepEqual(
        res.items.map((i) => i.kind),
        ['SETORAN']
      );
      assert.equal(res.items[0].amount, undefined);
    });

    it('akses_pengurus_penuh_petugas_hanya_setoran_anggota_dan_orang_luar_ditolak', async () => {
      const s = await scenario();
      const other = await scenario();
      await s.dep('SUBMITTED');
      const joiner = await makeUser(prisma);
      await prisma.komunitasJoinRequest.create({ data: { userId: joiner.id, komunitasId: s.komunitas.id } });
      const asPetugas = await antrean.get(s.komunitas.id, {}, s.petugas.auth);
      assert.deepEqual(asPetugas.counts, { setoran: 1, pencairan: 0, bergabung: 0, koreksi: 0, total: 1 });
      assert.deepEqual(
        asPetugas.items.map((i) => i.kind),
        ['SETORAN']
      );
      assert.equal((await antrean.get(s.komunitas.id, {}, s.pengurus.auth)).counts.bergabung, 1);
      await rejects(antrean.get(s.komunitas.id, {}, s.anggota.auth), ForbiddenException);
      await rejects(antrean.get(s.komunitas.id, {}, other.pengurus.auth), ForbiddenException);
      const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
      assert.equal((await antrean.get(s.komunitas.id, {}, admin)).counts.total, 2);
    });

    it('field_tambahan_setoran_pencairan_bergabung_koreksi_untuk_layar_pengurus', async () => {
      const s = await scenario();
      await prisma.komunitasMembership.update({ where: { id: s.anggota.m.id }, data: { memberCode: `UJI-${Date.now()}` } });
      const member = await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: s.anggota.m.id } });
      const dep = await s.dep('SUBMITTED');
      const rules = await new PointRulesService(prisma).get();
      const wr = await prisma.savingsWithdrawalRequest.create({
        data: { membershipId: s.anggota.m.id, komunitasId: s.komunitas.id, amount: 5000, requestedById: s.anggota.u.id }
      });
      withdrawalIds.push(wr.id);
      const joiner = await makeUser(prisma);
      await prisma.komunitasJoinRequest.create({ data: { userId: joiner.id, komunitasId: s.komunitas.id } });
      const vd = await s.verified();
      const cr = await prisma.wasteTransactionCorrectionRequest.create({
        data: {
          wasteTransactionId: vd.id,
          komunitasId: s.komunitas.id,
          requestedById: s.petugas.u.id,
          payload: s.corr(s.itemB, 1.5) as never,
          reason: 'Salah timbang'
        }
      });
      requestIds.push(cr.id);
      const res = await antrean.get(s.komunitas.id, {}, s.pengurus.auth);
      const setoran = res.items.find((i) => i.kind === 'SETORAN' && i.id === dep.id)!;
      assert.equal(setoran.memberCode, member.memberCode);
      assert.deepEqual(setoran.lineCodes, [s.itemA.sku]);
      assert.equal(setoran.points, depositPoints(Number(dep.totalWeightKg), rules));
      const pencairan = res.items.find((i) => i.kind === 'PENCAIRAN')!;
      assert.equal(pencairan.memberCode, member.memberCode);
      // balance = balanceAfter baris ledger terakhir per seq; 0 bila belum ada baris.
      assert.equal(pencairan.balance, 0);
      await prisma.savingsLedgerEntry.create({
        data: { membershipId: s.anggota.m.id, type: 'SETORAN', amount: 12000, balanceAfter: 12000 }
      });
      await prisma.savingsLedgerEntry.create({
        data: { membershipId: s.anggota.m.id, type: 'SETORAN', amount: 8000, balanceAfter: 20000 }
      });
      const res2 = await antrean.get(s.komunitas.id, {}, s.pengurus.auth);
      assert.equal(res2.items.find((i) => i.kind === 'PENCAIRAN')!.balance, 20000);
      const savings = new SavingsService(prisma, fakeConfig({}));
      const list = await savings.listKomunitasWithdrawalRequests(s.pengurus.auth, s.komunitas.id, 'PENDING');
      assert.equal(list.find((r) => r.id === wr.id)!.balance, 20000);
      const bergabung = res.items.find((i) => i.kind === 'BERGABUNG')!;
      assert.equal(bergabung.memberCode, undefined);
      const koreksi = res.items.find((i) => i.kind === 'KOREKSI')!;
      assert.equal(koreksi.anggotaName, (await prisma.user.findUniqueOrThrow({ where: { id: s.anggota.u.id } })).name);
      assert.equal(koreksi.beforeKg, Number(vd.totalWeightKg));
      assert.equal(koreksi.afterKg, 1.5);
      assert.equal(koreksi.requestedById, s.petugas.u.id);
      assert.equal(koreksi.requestedByName, (await prisma.user.findUniqueOrThrow({ where: { id: s.petugas.u.id } })).name);
    });

    it('antrean_kosong_bentuk_respons_stabil', async () => {
      const s = await scenario();
      const res = await antrean.get(s.komunitas.id, {}, s.pengurus.auth);
      assert.deepEqual(res.counts, { setoran: 0, pencairan: 0, bergabung: 0, koreksi: 0, total: 0 });
      assert.deepEqual(res.items, []);
      assert.equal(res.oldestCreatedAt, null);
    });
  });

  describe('2b. locked di daftar setoran dan lastPriceChangeAt komunitas', () => {
    it('locked_hanya_untuk_setoran_di_penyelesaian_CONFIRMED_dan_lastPriceChangeAt_dari_riwayat_harga', async () => {
      const s = await scenario();
      const settled = await s.dep('VERIFIED');
      const open = await s.dep('VERIFIED');
      const cancelled = await s.dep('VERIFIED');
      for (const [d, status] of [
        [settled, 'CONFIRMED'],
        [cancelled, 'CANCELLED']
      ] as const) {
        const st = await prisma.cashSettlement.create({
          data: {
            komunitasId: s.komunitas.id,
            createdById: s.pengurus.u.id,
            status,
            totalReceived: 6000,
            items: { create: [{ transactionId: d.id, suggestedAmount: 6000, finalAmount: 6000, pointsBefore: 0, pointsAfter: 0 }] }
          }
        });
        settlementIds.push(st.id);
      }
      const res = await waste.findMany({ komunitasId: s.komunitas.id } as never, s.pengurus.auth);
      assert.equal((res.items.find((i) => i.id === settled.id) as { locked?: boolean } | undefined)?.locked, true);
      assert.equal((res.items.find((i) => i.id === open.id) as { locked?: boolean } | undefined)?.locked, false);
      assert.equal((res.items.find((i) => i.id === cancelled.id) as { locked?: boolean } | undefined)?.locked, false);

      const before = (await komunitasService.findOneForViewer(s.komunitas.id, s.pengurus.auth)) as Record<string, unknown>;
      assert.equal(before.lastPriceChangeAt, null);
      const at = new Date('2026-12-01T03:00:00.000Z');
      await prisma.wasteCatalogPriceHistory.create({
        data: { itemId: s.itemA.id, price: 3000, effectiveDate: new Date('2026-11-01T03:00:00.000Z') }
      });
      await prisma.wasteCatalogPriceHistory.create({ data: { itemId: s.itemB.id, price: 9900, effectiveDate: at } });
      const after2 = (await komunitasService.findOneForViewer(s.komunitas.id, s.pengurus.auth)) as Record<string, unknown>;
      assert.equal(after2.lastPriceChangeAt, at.toISOString());
      // Anggota biasa tidak mendapat field ini.
      const asAnggota = (await komunitasService.findOneForViewer(s.komunitas.id, s.anggota.auth)) as Record<string, unknown>;
      assert.equal(asAnggota.lastPriceChangeAt, undefined);
    });
  });

  describe('3. batas koreksi langsung Pengurus', () => {
    it('lewat_batas_ditolak_400_di_dalam_batas_lolos_dan_admin_global_tidak_dikenai', async () => {
      const s = await scenario({ setting: { pengurusCorrectionLimitDays: 3 } });
      const old = await s.dep('SUBMITTED', daysAgo(5));
      await rejects(
        waste.correctByStaff(old.id, s.corr(), s.pengurus.auth),
        BadRequestException,
        /Koreksi hanya dapat dilakukan dalam 3 hari sejak tanggal timbang\. Batas diatur Pengurus\./
      );
      const fresh = await s.dep('SUBMITTED', daysAgo(2));
      await waste.correctByStaff(fresh.id, s.corr(), s.pengurus.auth);
      assert.equal(Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: fresh.id } })).totalValue), 9900);
      const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
      await waste.correctByStaff(old.id, { ...s.corr(), reason: 'Koreksi uji admin' }, admin);
      assert.equal(Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: old.id } })).totalValue), 9900);
    });

    it('bawaan_365_hari_setoran_lama_300_hari_masih_boleh', async () => {
      const s = await scenario();
      const d = await s.dep('SUBMITTED', daysAgo(300));
      await waste.correctByStaff(d.id, s.corr(), s.pengurus.auth);
    });

    it('batas_juga_berlaku_pada_setoran_terverifikasi', async () => {
      const s = await scenario({ setting: { pengurusCorrectionLimitDays: 3 } });
      const d = await s.verified(daysAgo(1));
      await prisma.wasteTransaction.update({ where: { id: d.id }, data: { weighedAt: daysAgo(10) } });
      await rejects(waste.correctByStaff(d.id, s.corr(), s.pengurus.auth), BadRequestException, /dalam 3 hari/);
    });
  });

  describe('4. persetujuan wajib Pengurus lain', () => {
    it('dua_pengurus_koreksi_langsung_VERIFIED_403_SUBMITTED_boleh_ajukan_dan_disetujui_pengurus_lain', async () => {
      const s = await scenario({ extraPengurus: true, setting: { pengurusCorrectionNeedsApproval: true } });
      const p2 = s.pengurus2!;
      const d = await s.verified();
      await rejects(waste.correctByStaff(d.id, s.corr(), s.pengurus.auth), ForbiddenException, /persetujuan Pengurus lain/);
      // SUBMITTED tidak terpengaruh.
      const sub = await s.dep('SUBMITTED');
      await waste.correctByStaff(sub.id, s.corr(), s.pengurus.auth);
      // Pengurus boleh membuat pengajuan; Petugas tetap boleh.
      const req = await requests.create(d.id, { payload: s.corr() as never, reason: 'Salah timbang' }, s.pengurus.auth);
      requestIds.push(req.id);
      assert.equal(req.status, 'PENDING');
      await rejects(requests.approve(req.id, s.pengurus.auth), ForbiddenException, /sendiri/);
      const approved = await requests.approve(req.id, p2.auth);
      assert.equal(approved.status, 'APPROVED');
      assert.equal(Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } })).totalValue), 9900);
      // Admin global tidak dikenai.
      const d2 = await s.verified();
      const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
      await waste.correctByStaff(d2.id, { ...s.corr(), reason: 'Koreksi uji admin' }, admin);
    });

    it('satu_pengurus_setelan_diabaikan_langsung_boleh_dan_Pengurus_tidak_perlu_mengajukan', async () => {
      const s = await scenario({ setting: { pengurusCorrectionNeedsApproval: true } });
      const d = await s.verified();
      await waste.correctByStaff(d.id, s.corr(), s.pengurus.auth);
      assert.equal(Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } })).totalValue), 9900);
      const d2 = await s.verified();
      await rejects(
        requests.create(d2.id, { payload: s.corr() as never, reason: 'x' }, s.pengurus.auth),
        ForbiddenException,
        /mengoreksi setoran langsung/
      );
    });

    it('setelan_mati_dua_pengurus_langsung_boleh_dan_Pengurus_tidak_boleh_mengajukan', async () => {
      const s = await scenario({ extraPengurus: true });
      const d = await s.verified();
      await rejects(requests.create(d.id, { payload: s.corr() as never, reason: 'x' }, s.pengurus.auth), ForbiddenException);
      await waste.correctByStaff(d.id, s.corr(), s.pengurus.auth);
    });

    it('pengurus_nonaktif_tidak_dihitung_sebagai_pengurus_aktif', async () => {
      const s = await scenario({ extraPengurus: true, setting: { pengurusCorrectionNeedsApproval: true } });
      await prisma.komunitasMembership.update({ where: { id: s.pengurus2!.m.id }, data: { status: 'INACTIVE' } });
      const d = await s.verified();
      await waste.correctByStaff(d.id, s.corr(), s.pengurus.auth);
    });
  });

  describe('5. larangan hapus oleh Pengurus', () => {
    it('ditolak_403_bila_dimatikan_termasuk_pratinjau_dan_diizinkan_bila_menyala', async () => {
      const off = await scenario({ setting: { pengurusCanDeleteDeposits: false } });
      const d = await off.dep('SUBMITTED');
      await rejects(waste.remove(d.id, off.pengurus.auth, 'salah catat'), ForbiddenException, /tidak mengizinkan Pengurus menghapus/);
      await rejects(waste.previewDelete(d.id, off.pengurus.auth), ForbiddenException);
      assert.equal((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d.id } })).deletedAt, null);
      // Petugas (bukan Pengurus) dan admin global tidak terpengaruh.
      await waste.remove(d.id, off.petugas.auth, 'salah catat');
      const d2 = await off.dep('SUBMITTED');
      await waste.remove(d2.id, authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN'), 'salah catat');

      const on = await scenario();
      const d3 = await on.dep('SUBMITTED');
      await waste.remove(d3.id, on.pengurus.auth, 'salah catat');
      assert.ok((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: d3.id } })).deletedAt);
    });
  });

  describe('6. notifikasi ke anggota pemilik setoran', () => {
    it('koreksi_SUBMITTED_koreksi_VERIFIED_dan_hapus_memberi_tahu_anggota_dengan_transactionId', async () => {
      const s = await scenario();
      const sub = await s.dep('SUBMITTED');
      sent.length = 0;
      await waste.correctByStaff(sub.id, s.corr(), s.pengurus.auth);
      await flush();
      const a = sent.filter((n) => n.userId === s.anggota.u.id);
      assert.equal(a.length, 1);
      assert.equal(a[0].type, 'TRANSACTION');
      assert.equal(a[0].metadata?.transactionId, sub.id);
      assert.equal(a[0].metadata?.komunitasId, s.komunitas.id);

      const ver = await s.verified();
      sent.length = 0;
      await waste.correctByStaff(ver.id, s.corr(), s.pengurus.auth);
      await flush();
      const b = sent.filter((n) => n.userId === s.anggota.u.id && /dikoreksi/.test(n.title));
      assert.equal(b.length, 1);
      assert.equal(b[0].metadata?.transactionId, ver.id);

      sent.length = 0;
      await waste.remove(ver.id, s.pengurus.auth, 'Salah catat');
      await flush();
      const c = sent.filter((n) => n.userId === s.anggota.u.id && n.title === 'Setoran dihapus');
      assert.equal(c.length, 1);
      assert.equal(c[0].type, 'TRANSACTION');
      assert.equal(c[0].metadata?.transactionId, ver.id);
    });

    it('persetujuan_koreksi_memberi_tahu_anggota_dan_tanpa_kirim_bila_anggota_adalah_pelaku', async () => {
      const s = await scenario({ extraPengurus: true, setting: { pengurusCorrectionNeedsApproval: true } });
      const d = await s.verified();
      const req = await requests.create(d.id, { payload: s.corr() as never, reason: 'Salah timbang' }, s.pengurus.auth);
      requestIds.push(req.id);
      sent.length = 0;
      await requests.approve(req.id, s.pengurus2!.auth);
      await flush();
      assert.equal(sent.filter((n) => n.userId === s.anggota.u.id && /dikoreksi/.test(n.title)).length, 1);

      // Pelaku = pemilik setoran (admin global yang juga pemilik): tidak ada notifikasi ke dirinya.
      const own = await s.dep('SUBMITTED');
      sent.length = 0;
      await waste.correctByStaff(own.id, { ...s.corr(), reason: 'Koreksi uji admin' }, authUser(s.anggota.u.id, [], 'SUPER_ADMIN'));
      await flush();
      assert.equal(sent.filter((n) => n.userId === s.anggota.u.id).length, 0);
      const own2 = await s.dep('SUBMITTED');
      sent.length = 0;
      await waste.remove(own2.id, authUser(s.anggota.u.id, [], 'SUPER_ADMIN'), 'Hapus uji admin');
      await flush();
      assert.equal(sent.filter((n) => n.userId === s.anggota.u.id).length, 0);
    });
  });
});
