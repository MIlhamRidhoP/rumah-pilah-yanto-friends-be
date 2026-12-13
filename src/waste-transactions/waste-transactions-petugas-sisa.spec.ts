/**
 * Sisa peran Petugas (keputusan pemilik 10 Des 2026): checkedById, total di kertas, batas hari per komunitas, chip "Baru", deteksi duplikat.
 * Berjalan di rumahpilah_test; butuh migrasi 20261210110000_petugas_sisa. Jalankan lewat pembungkus uji: pnpm run test:petugas-sisa
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { NotificationsService } from '../notifications/notifications.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { WeighSessionsService } from '../komunitas/weigh-sessions.service';
import { SetPaperTotalDto } from '../komunitas/dto/set-paper-total.dto';
import { UpdateKomunitasDto } from '../komunitas/dto/update-komunitas.dto';
import { CorrectionRequestsService } from '../correction-requests/correction-requests.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit
} from '../savings/test-support';

let prisma: PrismaService;
let waste: ReturnType<typeof buildWasteService>;
let sessions: WeighSessionsService;
let komunitasService: KomunitasService;
let requests: CorrectionRequestsService;
const requestIds: string[] = [];
const komunitasIds: string[] = [];

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const dateKey = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
const rejects = (p: Promise<unknown>, cls: new (...a: never[]) => Error, re?: RegExp) =>
  assert.rejects(p, (e: Error) => e instanceof cls && (!re || re.test(e.message)));

async function scenario() {
  const komunitas = await makeKomunitas(prisma, 0);
  komunitasIds.push(komunitas.id);
  const mk = async (role: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS') => {
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, komunitas.id, role);
    return { u, m, auth: authUser(u.id, [{ membershipId: m.id, komunitasId: komunitas.id, role }]) };
  };
  const anggota = await mk('ANGGOTA');
  const petugas = await mk('PETUGAS');
  const pengurus = await mk('PENGURUS');
  const itemA = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 3000 });
  const itemB = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 9900 });
  const dep = (status: 'SUBMITTED' | 'VERIFIED' = 'SUBMITTED', weighedAt: Date | null = null, qty = 2, recorder = petugas) =>
    makeDepositWithLines(prisma, {
      komunitasId: komunitas.id,
      petugasMembershipId: recorder.m.id,
      anggotaMembershipId: anggota.m.id,
      status,
      weighedAt,
      lines: [{ catalogItemId: itemA.id, qty, unitPrice: 3000 }]
    });
  const body = (weighedAt?: string, qty = 2, item = itemA, clientRequestId?: string) =>
    ({
      komunitasId: komunitas.id,
      anggotaMembershipId: anggota.m.id,
      totalWeightKg: qty,
      ...(weighedAt ? { weighedAt } : {}),
      ...(clientRequestId ? { clientRequestId } : {}),
      lines: [{ catalogItemId: item.id, material: 'Bahan uji', wasteType: 'PLASTIK', qty, uom: 'KG', unitPrice: item.currentPrice }]
    }) as never;
  const corr = (item = itemB, qty = 1) => ({
    totalWeightKg: qty,
    lines: [{ catalogItemId: item.id, material: 'Bahan uji', wasteType: 'PLASTIK' as const, qty, uom: 'KG' as const, unitPrice: 9900 }]
  });
  return { komunitas, anggota, petugas, pengurus, itemA, itemB, dep, body, corr };
}

describe('Sisa peran Petugas', () => {
  before(async () => {
    prisma = await createTestPrisma();
    waste = buildWasteService(prisma, { ledgerWrite: false });
    sessions = new WeighSessionsService(prisma);
    const authStub = { assertStillGlobalAdmin: async () => undefined, invalidateSessions: async () => undefined } as unknown as AuthService;
    komunitasService = new KomunitasService(prisma, authStub, new NotificationsService(prisma), new WasteCatalogService(prisma));
    requests = new CorrectionRequestsService(prisma, waste.service, { notify: async () => undefined } as never);
  });
  after(async () => {
    await prisma.wasteTransactionCorrectionRequest.deleteMany({ where: { id: { in: requestIds } } });
    await prisma.auditLog.deleteMany({ where: { entityType: 'WasteTransactionCorrectionRequest', entityId: { in: requestIds } } });
    await prisma.auditLog.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    await prisma.pointsLedgerEntry.deleteMany({ where: { membership: { komunitasId: { in: komunitasIds } } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  describe('1. checkedById di detail sesi', () => {
    it('detail_dan_daftar_memuat_id_penanda_dan_null_bila_belum', async () => {
      const s = await scenario();
      const when = daysAgo(1);
      await s.dep('SUBMITTED', when);
      const date = dateKey(when);
      assert.equal((await sessions.getSessionDetail(s.komunitas.id, date, s.pengurus.auth)).check.checkedById, null);
      await sessions.markChecked(s.komunitas.id, date, s.pengurus.auth);
      const detail = await sessions.getSessionDetail(s.komunitas.id, date, s.petugas.auth);
      assert.equal(detail.check.checkedById, s.pengurus.u.id);
      assert.equal(detail.check.checked, true);
      const list = await sessions.listSessions(s.komunitas.id, {}, s.petugas.auth);
      assert.equal(list.items.find((i) => i.date === date)?.checkedById, s.pengurus.u.id);
    });
  });

  describe('2. total di kertas per sesi', () => {
    it('simpan_ubah_hapus_dan_tampil_di_detail_dengan_audit', async () => {
      const s = await scenario();
      const when = daysAgo(1);
      await s.dep('SUBMITTED', when);
      const date = dateKey(when);
      assert.equal((await sessions.getSessionDetail(s.komunitas.id, date, s.petugas.auth)).paperTotal, null);

      const saved = await sessions.setPaperTotal(s.komunitas.id, date, 125000, s.petugas.auth);
      assert.equal(saved.paperTotal?.amount, 125000);
      assert.equal(saved.paperTotal?.updatedByName, s.petugas.u.name);
      const detail = await sessions.getSessionDetail(s.komunitas.id, date, s.pengurus.auth);
      assert.equal(detail.paperTotal?.amount, 125000);
      assert.ok(detail.paperTotal?.updatedAt);

      await sessions.setPaperTotal(s.komunitas.id, date, 130000, s.pengurus.auth);
      assert.equal((await sessions.getSessionDetail(s.komunitas.id, date, s.petugas.auth)).paperTotal?.amount, 130000);
      assert.equal(await prisma.weighSessionNote.count({ where: { komunitasId: s.komunitas.id } }), 1);

      await sessions.setPaperTotal(s.komunitas.id, date, 0, s.petugas.auth);
      assert.equal((await sessions.getSessionDetail(s.komunitas.id, date, s.petugas.auth)).paperTotal?.amount, 0);

      const cleared = await sessions.setPaperTotal(s.komunitas.id, date, null, s.petugas.auth);
      assert.equal(cleared.paperTotal, null);
      assert.equal((await sessions.getSessionDetail(s.komunitas.id, date, s.petugas.auth)).paperTotal, null);
      assert.equal(await prisma.weighSessionNote.count({ where: { komunitasId: s.komunitas.id } }), 0);

      const actions = (
        await prisma.auditLog.findMany({
          where: { komunitasId: s.komunitas.id, entityType: 'WeighSessionNote' },
          orderBy: { createdAt: 'asc' }
        })
      ).map((l) => l.action);
      assert.deepEqual(actions, [
        'WEIGH_SESSION_PAPER_TOTAL_SET',
        'WEIGH_SESSION_PAPER_TOTAL_SET',
        'WEIGH_SESSION_PAPER_TOTAL_SET',
        'WEIGH_SESSION_PAPER_TOTAL_CLEARED'
      ]);
      // Hapus saat tidak ada baris tidak menulis audit baru dan tidak gagal.
      await sessions.setPaperTotal(s.komunitas.id, date, null, s.petugas.auth);
    });

    it('anggota_dan_staf_komunitas_lain_ditolak_serta_tanggal_tidak_sah_400', async () => {
      const s = await scenario();
      const other = await scenario();
      await rejects(sessions.setPaperTotal(s.komunitas.id, '2026-12-01', 1000, s.anggota.auth), ForbiddenException);
      await rejects(sessions.setPaperTotal(s.komunitas.id, '2026-12-01', 1000, other.petugas.auth), ForbiddenException);
      await rejects(sessions.setPaperTotal(s.komunitas.id, '2026-02-30', 1000, s.petugas.auth), BadRequestException);
    });

    it('dto_menerima_bilangan_bulat_nol_atau_lebih_dan_null_selain_itu_ditolak', async () => {
      const ok = async (v: unknown) => (await validate(plainToInstance(SetPaperTotalDto, { amount: v }))).length === 0;
      assert.equal(await ok(0), true);
      assert.equal(await ok(250000), true);
      assert.equal(await ok(null), true);
      assert.equal(await ok(-1), false);
      assert.equal(await ok(1.5), false);
      assert.equal(await ok('abc'), false);
      assert.equal((await validate(plainToInstance(SetPaperTotalDto, {}))).length > 0, true);
    });
  });

  describe('3. batas hari per komunitas', () => {
    it('bawaan_14_dan_7_muncul_di_respons_setelan_dan_bisa_diubah_pengurus_dengan_audit', async () => {
      const s = await scenario();
      const before = await komunitasService.findOneForViewer(s.komunitas.id, s.pengurus.auth);
      assert.equal((before as { backdateLimitDays: number }).backdateLimitDays, 14);
      assert.equal((before as { correctionLimitDays: number }).correctionLimitDays, 7);
      const dto = plainToInstance(UpdateKomunitasDto, { backdateLimitDays: 30, correctionLimitDays: 3 });
      assert.equal((await validate(dto)).length, 0);
      await komunitasService.update(s.komunitas.id, dto, s.pengurus.u.id);
      const after2 = await komunitasService.findOneForViewer(s.komunitas.id, s.pengurus.auth);
      assert.equal((after2 as { backdateLimitDays: number }).backdateLimitDays, 30);
      assert.equal((after2 as { correctionLimitDays: number }).correctionLimitDays, 3);
      const log = await prisma.auditLog.findFirst({ where: { komunitasId: s.komunitas.id, action: 'KOMUNITAS_STAFF_LIMITS_CHANGED' } });
      assert.ok(log);
      assert.deepEqual((log.diff as Record<string, unknown>).backdateLimitDays, { from: 14, to: 30 });
      for (const bad of [{ backdateLimitDays: 0 }, { correctionLimitDays: -1 }, { backdateLimitDays: 1.5 }, { correctionLimitDays: 400 }]) {
        assert.ok((await validate(plainToInstance(UpdateKomunitasDto, bad))).length > 0, JSON.stringify(bad));
      }
    });

    it('create_staf_tolak_lebih_dari_14_hari_terima_dalam_batas_admin_tidak_dibatasi', async () => {
      const s = await scenario();
      await rejects(
        waste.service.create(s.body(daysAgo(20).toISOString()), s.petugas.auth),
        BadRequestException,
        /^Tanggal timbang lebih dari 14 hari yang lalu\. Batas diatur Pengurus\.$/
      );
      await rejects(waste.service.create(s.body(daysAgo(20).toISOString()), s.pengurus.auth), BadRequestException, /14 hari/);
      const ok = await waste.service.create(s.body(daysAgo(10).toISOString()), s.petugas.auth);
      trackDeposit(ok.id);
      const sekarang = await waste.service.create(s.body(undefined, 3), s.petugas.auth);
      trackDeposit(sekarang.id);
      // Admin A3-D3 (disengaja): Admin global KINI mengikuti batas mundur komunitas (dulu dibebaskan).
      const admin = await makeUser(prisma);
      const adminAuth = authUser(admin.id, [], 'SUPER_ADMIN');
      await rejects(waste.service.create(s.body(daysAgo(20).toISOString(), 4), adminAuth), BadRequestException, /14 hari/);
      const viaAdmin = await waste.service.create(s.body(daysAgo(10).toISOString(), 4), adminAuth);
      trackDeposit(viaAdmin.id);
    });

    it('batas_mengikuti_nilai_komunitas', async () => {
      const s = await scenario();
      await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { backdateLimitDays: 30 } });
      const ok = await waste.service.create(s.body(daysAgo(20).toISOString()), s.petugas.auth);
      trackDeposit(ok.id);
      await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { backdateLimitDays: 3 } });
      await rejects(waste.service.create(s.body(daysAgo(5).toISOString(), 5), s.petugas.auth), BadRequestException, /lebih dari 3 hari/);
    });

    it('koreksi_langsung_petugas_SUBMITTED_hanya_dalam_batas_pengurus_bebas', async () => {
      const s = await scenario();
      const tua = await s.dep('SUBMITTED', daysAgo(10));
      await rejects(
        waste.service.correctByStaff(tua.id, s.corr() as never, s.petugas.auth),
        BadRequestException,
        /^Koreksi hanya dapat dilakukan dalam 7 hari sejak tanggal timbang\. Batas diatur Pengurus\.$/
      );
      await waste.service.correctByStaff(tua.id, s.corr() as never, s.pengurus.auth);
      assert.equal(Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: tua.id } })).totalValue), 9900);
      const baru = await s.dep('SUBMITTED', daysAgo(3));
      await waste.service.correctByStaff(baru.id, s.corr() as never, s.petugas.auth);
      assert.equal(Number((await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: baru.id } })).totalValue), 9900);
    });

    it('koreksi_memundurkan_tanggal_timbang_melewati_batas_ditolak', async () => {
      const s = await scenario();
      const d = await s.dep('SUBMITTED', daysAgo(1));
      await rejects(
        waste.service.correctByStaff(d.id, { ...s.corr(), weighedAt: daysAgo(20).toISOString() } as never, s.pengurus.auth),
        BadRequestException,
        /lebih dari 14 hari/
      );
    });

    it('pengajuan_koreksi_dihitung_dari_waktu_verifikasi', async () => {
      const s = await scenario();
      const d = await s.dep('SUBMITTED', daysAgo(30));
      await waste.service.updateStatus(d.id, 'VERIFIED', s.pengurus.auth);
      await waste.settle();
      // Baru diverifikasi: boleh walau tanggal timbang 30 hari lalu.
      const r = await requests.create(d.id, { payload: s.corr() as never, reason: 'Salah timbang' }, s.petugas.auth);
      requestIds.push(r.id);
      await requests.cancel(r.id, s.petugas.auth);
      // Verifikasi dimundurkan 10 hari: melewati batas 7 hari.
      await prisma.auditLog.updateMany({
        where: { entityType: 'WasteTransaction', entityId: d.id, action: 'WASTE_TRANSACTION_STATUS_CHANGED' },
        data: { createdAt: daysAgo(10) }
      });
      await rejects(
        requests.create(d.id, { payload: s.corr() as never, reason: 'Salah timbang' }, s.petugas.auth),
        BadRequestException,
        /^Koreksi hanya dapat dilakukan dalam 7 hari sejak tanggal verifikasi\. Batas diatur Pengurus\.$/
      );
    });
  });

  describe('4. chip Baru di Verifikasi', () => {
    it('isNew_per_pengguna_hanya_SUBMITTED_dan_hilang_setelah_rincian_dibuka_staf', async () => {
      const s = await scenario();
      const sub = await s.dep('SUBMITTED');
      const ver = await s.dep('VERIFIED');
      const list = (u: ReturnType<typeof authUser>) => waste.service.findMany({ komunitasId: s.komunitas.id } as never, u);
      const flag = async (u: ReturnType<typeof authUser>, id: string) =>
        ((await list(u)).items.find((i) => i.id === id) as { isNew?: boolean } | undefined)?.isNew;

      assert.equal(await flag(s.pengurus.auth, sub.id), true);
      assert.equal(await flag(s.petugas.auth, sub.id), true);
      assert.equal(await flag(s.pengurus.auth, ver.id), false);
      assert.equal(await flag(s.anggota.auth, sub.id), false);

      await waste.service.findOne(sub.id, s.pengurus.auth);
      await waste.service.findOne(sub.id, s.pengurus.auth);
      assert.equal(await flag(s.pengurus.auth, sub.id), false);
      assert.equal(await flag(s.petugas.auth, sub.id), true);
      assert.equal(await prisma.wasteTransactionView.count({ where: { wasteTransactionId: sub.id } }), 1);

      // Anggota membuka rincian: tidak mencatat view.
      await waste.service.findOne(sub.id, s.anggota.auth);
      assert.equal(await prisma.wasteTransactionView.count({ where: { wasteTransactionId: sub.id, userId: s.anggota.u.id } }), 0);
    });

    it('daftar_tanpa_N_plus_1_satu_query_view_per_halaman', async () => {
      const s = await scenario();
      for (let i = 0; i < 5; i += 1) await s.dep('SUBMITTED');
      const spy = prisma as unknown as { wasteTransactionView: { findMany: (...a: unknown[]) => unknown } };
      const original = spy.wasteTransactionView.findMany.bind(spy.wasteTransactionView);
      let calls = 0;
      spy.wasteTransactionView.findMany = (...a: unknown[]) => {
        calls += 1;
        return original(...a);
      };
      try {
        const res = await waste.service.findMany({ komunitasId: s.komunitas.id } as never, s.pengurus.auth);
        assert.equal(res.items.length, 5);
        assert.equal(calls, 1);
      } finally {
        spy.wasteTransactionView.findMany = original;
      }
    });

    it('kegagalan_catat_view_tidak_menggagalkan_pembacaan', async () => {
      const s = await scenario();
      const sub = await s.dep('SUBMITTED');
      const spy = prisma as unknown as { wasteTransactionView: { upsert: (...a: unknown[]) => unknown } };
      const original = spy.wasteTransactionView.upsert.bind(spy.wasteTransactionView);
      spy.wasteTransactionView.upsert = () => Promise.reject(new Error('gagal sengaja'));
      try {
        const one = await waste.service.findOne(sub.id, s.pengurus.auth);
        assert.equal(one.id, sub.id);
      } finally {
        spy.wasteTransactionView.upsert = original;
      }
    });
  });

  describe('5. deteksi duplikat', () => {
    it('mengembalikan_peringatan_untuk_setoran_kembar_dan_tidak_menolak_pencatatan', async () => {
      const s = await scenario();
      const first = await waste.service.create(s.body(undefined, 2, s.itemA, `uji-${randomUUID()}`), s.petugas.auth);
      trackDeposit(first.id);
      const check = await waste.service.duplicateCheck(s.body(undefined, 2) as never, s.petugas.auth);
      assert.equal(check.duplicates.length, 1);
      assert.equal(check.duplicates[0].id, first.id);
      assert.equal(check.duplicates[0].recordedByName, s.petugas.u.name);
      assert.equal(check.duplicates[0].totalWeightKg, 2);
      assert.equal(check.duplicates[0].totalValue, 6000);
      assert.ok(check.duplicates[0].createdAt);
      // Toleransi 0,01 kg pada berat total.
      assert.equal(
        (await waste.service.duplicateCheck({ ...(s.body(undefined, 2) as object), totalWeightKg: 2.009 } as never, s.pengurus.auth))
          .duplicates.length,
        1
      );
      assert.equal(
        (await waste.service.duplicateCheck({ ...(s.body(undefined, 2) as object), totalWeightKg: 2.02 } as never, s.pengurus.auth))
          .duplicates.length,
        0
      );
      // Pencatatan kembar tetap diterima (peringatan, bukan penolakan).
      const second = await waste.service.create(s.body(undefined, 2, s.itemA, `uji-${randomUUID()}`), s.petugas.auth);
      trackDeposit(second.id);
      assert.notEqual(second.id, first.id);
      assert.equal((await waste.service.duplicateCheck(s.body(undefined, 2) as never, s.petugas.auth)).duplicates.length, 2);
    });

    it('bukan_duplikat_bila_baris_berbeda_anggota_berbeda_tanggal_berbeda_lebih_24_jam_atau_terhapus', async () => {
      const s = await scenario();
      const first = await waste.service.create(s.body(undefined, 2), s.petugas.auth);
      trackDeposit(first.id);
      const n = async (b: unknown) => (await waste.service.duplicateCheck(b as never, s.petugas.auth)).duplicates.length;
      assert.equal(await n(s.body(undefined, 2, s.itemB)), 0, 'baris/jenis berbeda');
      assert.equal(await n({ ...(s.body(undefined, 2) as object), anggotaMembershipId: undefined }), 0, 'tanpa anggota');
      assert.equal(await n(s.body(daysAgo(2).toISOString(), 2)), 0, 'tanggal timbang berbeda');
      assert.equal(await n(s.body(undefined, 2)), 1);
      await prisma.wasteTransaction.update({ where: { id: first.id }, data: { createdAt: daysAgo(2) } });
      assert.equal(await n(s.body(undefined, 2)), 0, 'dicatat lebih dari 24 jam lalu');
      await prisma.wasteTransaction.update({ where: { id: first.id }, data: { createdAt: new Date(), deletedAt: new Date() } });
      assert.equal(await n(s.body(undefined, 2)), 0, 'setoran terhapus');
    });

    it('hanya_petugas_atau_pengurus_komunitas_itu', async () => {
      const s = await scenario();
      const other = await scenario();
      await rejects(waste.service.duplicateCheck(s.body() as never, s.anggota.auth), ForbiddenException);
      await rejects(waste.service.duplicateCheck(s.body() as never, other.petugas.auth), ForbiddenException);
      assert.equal((await waste.service.duplicateCheck(s.body() as never, s.pengurus.auth)).duplicates.length, 0);
    });
  });

  describe('6. lineCodes di daftar dan totalPoints di detail sesi', () => {
    it('lineCodes_kode_katalog_urut_baris_unik_tanpa_N_plus_1_dan_detail_sesi_memuat_totalPoints', async () => {
      const s = await scenario();
      const tx = await makeDepositWithLines(prisma, {
        komunitasId: s.komunitas.id,
        petugasMembershipId: s.petugas.m.id,
        anggotaMembershipId: s.anggota.m.id,
        status: 'VERIFIED',
        weighedAt: new Date(),
        lines: [
          { catalogItemId: s.itemB.id, qty: 1, unitPrice: 9900 },
          { catalogItemId: s.itemA.id, qty: 2, unitPrice: 3000 },
          { catalogItemId: s.itemB.id, qty: 1, unitPrice: 9900 }
        ]
      });
      const sub = await s.dep('SUBMITTED', new Date());
      await prisma.pointsLedgerEntry.create({
        data: { membershipId: s.anggota.m.id, transactionId: tx.id, type: 'EARN', points: 42, balanceAfter: 42, description: 'uji' }
      });

      const spy = prisma as unknown as { wasteTransaction: { findMany: (...a: unknown[]) => unknown } };
      const original = spy.wasteTransaction.findMany.bind(spy.wasteTransaction);
      let calls = 0;
      spy.wasteTransaction.findMany = (...a: unknown[]) => {
        calls += 1;
        return original(...a);
      };
      let res: Awaited<ReturnType<typeof waste.service.findMany>>;
      try {
        res = await waste.service.findMany({ komunitasId: s.komunitas.id } as never, s.pengurus.auth);
      } finally {
        spy.wasteTransaction.findMany = original;
      }
      assert.equal(calls, 1, 'satu query setoran per halaman');
      assert.deepEqual(res.items.find((i) => i.id === tx.id)?.lineCodes, [s.itemB.sku, s.itemA.sku]);
      assert.deepEqual(res.items.find((i) => i.id === sub.id)?.lineCodes, [s.itemA.sku]);

      const detail = (await sessions.getSessionDetail(s.komunitas.id, dateKey(new Date()), s.pengurus.auth)) as {
        members: Array<{ anggotaMembershipId: string | null; totalPoints: number; pointsEstimated: boolean }>;
      };
      const row = detail.members.find((m) => m.anggotaMembershipId === s.anggota.m.id);
      assert.equal(row?.totalPoints, 42, 'poin VERIFIED dari buku poin; SUBMITTED dihitung 0');
      assert.equal(row?.pointsEstimated, true, 'ada setoran SUBMITTED yang poinnya belum dihitung');

      const list = (await sessions.listSessions(s.komunitas.id, {}, s.pengurus.auth)) as {
        items: Array<{ date: string; totalPoints: number }>;
      };
      assert.equal(list.items.find((i) => i.date === dateKey(new Date()))?.totalPoints, 42, 'sama dengan jumlah EARN di detail sesi');
    });

    it('totalPoints_tanpa_SUBMITTED_tidak_ditandai_pointsEstimated', async () => {
      const s = await scenario();
      await s.dep('VERIFIED', new Date());
      const detail = (await sessions.getSessionDetail(s.komunitas.id, dateKey(new Date()), s.pengurus.auth)) as {
        members: Array<{ totalPoints: number; pointsEstimated: boolean }>;
      };
      assert.equal(detail.members[0].totalPoints, 0);
      assert.equal(detail.members[0].pointsEstimated, false);
    });
  });
});
