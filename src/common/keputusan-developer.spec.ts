/**
 * Tes keputusan kelompok Developer (E1 & E2):
 * No. 3, 4, 38, 44, 91, 14, 31, 39, 41, 43, 37.
 * Dijalankan hanya ke rumahpilah_test dengan DATABASE_URL eksplisit.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { cleanDuplicateEarn } from '../points-wallet/clean-duplicate-earn';
import { EventsService } from '../events/events.service';
import { LeaderboardService } from '../leaderboard/leaderboard.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { SavingsController } from '../savings/savings.controller';
import { SavingsService } from '../savings/savings.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDeposit,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';

let prisma: PrismaService;
const settlementIds: string[] = [];

describe('Keputusan kelompok Developer', () => {
  before(async () => {
    prisma = await createTestPrisma();
  });

  after(async () => {
    if (settlementIds.length > 0) {
      await prisma.cashSettlement.deleteMany({ where: { id: { in: settlementIds } } });
    }
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  describe('No. 3: tolak Batalkan Penanda Bayar bila setoran sudah masuk penyelesaian bank sampah', () => {
    it('setoran_di_penyelesaian_CONFIRMED_ditolak_400_dan_di_luar_penyelesaian_tetap_boleh', async () => {
      const { service } = buildWasteService(prisma);
      const k = await makeKomunitas(prisma);
      const pengurus = await makeUser(prisma);
      const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const petugas = await makeUser(prisma);
      const pt = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
      const anggota = await makeUser(prisma);
      const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
      const pengurusAuth = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);

      const settledDeposit = await makeDeposit(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        totalValue: 15000
      });
      await prisma.wasteTransaction.update({
        where: { id: settledDeposit.id },
        data: { cashPaidAt: new Date(), cashPaidById: pengurus.id, cashPaidAmount: 15000 }
      });
      const settlement = await prisma.cashSettlement.create({
        data: {
          komunitasId: k.id,
          createdById: pengurus.id,
          status: 'CONFIRMED',
          totalReceived: 15000,
          items: {
            create: [{ transactionId: settledDeposit.id, suggestedAmount: 15000, finalAmount: 15000, pointsBefore: 0, pointsAfter: 0 }]
          }
        }
      });
      settlementIds.push(settlement.id);

      // Setoran yang masuk penyelesaian CONFIRMED tidak boleh dibatalkan penanda bayarnya.
      await assert.rejects(
        service.setCashPaid(settledDeposit.id, false, pengurusAuth),
        (err: { status?: number; message?: string }) =>
          err.status === 400 && /sudah masuk penyelesaian bank sampah\. Batalkan penyelesaiannya dulu\./i.test(err.message ?? '')
      );
      const stillPaid = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: settledDeposit.id } });
      assert.ok(stillPaid.cashPaidAt !== null, 'cashPaidAt tidak boleh hilang saat ditolak');

      // Setoran di luar penyelesaian tetap boleh dibatalkan penanda bayarnya.
      const freeDeposit = await makeDeposit(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        totalValue: 8000
      });
      await service.setCashPaid(freeDeposit.id, true, pengurusAuth);
      await service.setCashPaid(freeDeposit.id, false, pengurusAuth);
      const unpaid = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: freeDeposit.id } });
      assert.equal(unpaid.cashPaidAt, null, 'setoran di luar penyelesaian tetap boleh dibatalkan penanda bayarnya');
    });
  });

  describe('No. 4: server memberi tahu status sakelar SAVINGS_LEDGER_WRITE', () => {
    it('config_dan_balance_mencerminkan_sakelar_mati_dan_hidup', async () => {
      const k = await makeKomunitas(prisma);
      const u = await makeUser(prisma);
      const m = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');

      const offSvc = new SavingsService(prisma, { get: () => undefined });
      const offCtrl = new SavingsController(offSvc);
      assert.deepEqual(offCtrl.getConfig(), { ledgerWriteEnabled: false });
      assert.equal((await offSvc.getBalance(m.id)).ledgerWriteEnabled, false);

      const onSvc = new SavingsService(prisma, { get: (key) => (key === 'SAVINGS_LEDGER_WRITE' ? 'true' : undefined) });
      const onCtrl = new SavingsController(onSvc);
      assert.deepEqual(onCtrl.getConfig(), { ledgerWriteEnabled: true });
      assert.equal((await onSvc.getBalance(m.id)).ledgerWriteEnabled, true);
    });
  });

  describe('No. 5: pesan jelas 409 untuk setoran lama TANPA_KATALOG dan TANGGAL_SEBELUM_RIWAYAT_HARGA', () => {
    it('verifikasi_menjelaskan_penyebab_tanpa_katalog_dan_tanggal_sebelum_riwayat', async () => {
      const { service } = buildWasteService(prisma, { ledgerWrite: true });
      const k = await makeKomunitas(prisma);
      const pengurus = await makeUser(prisma);
      const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const petugas = await makeUser(prisma);
      const pt = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
      const anggota = await makeUser(prisma);
      const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
      const pengurusAuth = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);

      // 1) Baris TANPA_KATALOG (catalogItemId null)
      const txTanpaKatalog = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        lines: [{ catalogItemId: null, qty: 2, unitPrice: 2000 }]
      });
      await assert.rejects(
        service.updateStatus(txTanpaKatalog.id, 'VERIFIED', pengurusAuth),
        (err: { status?: number; message?: string }) =>
          err.status === 409 && /belum terhubung ke Daftar Harga/i.test(err.message ?? '') && /Koreksi Setoran/i.test(err.message ?? '')
      );

      // 2) Baris TANGGAL_SEBELUM_RIWAYAT_HARGA
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 3000 });
      const oldDate = new Date(item.createdAt.getTime() - 7 * 24 * 60 * 60 * 1000);
      const txOld = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        weighedAt: oldDate,
        lines: [{ catalogItemId: item.id, qty: 2, unitPrice: 3000 }]
      });
      await assert.rejects(
        service.updateStatus(txOld.id, 'VERIFIED', pengurusAuth),
        (err: { status?: number; message?: string }) =>
          err.status === 409 && /tanggal timbang lebih lama daripada riwayat harga/i.test(err.message ?? '')
      );
    });
  });

  describe('No. 38 (tampilan): detail setoran menampilkan nama pemverifikasi', () => {
    it('setoran_baru_dan_setoran_lama_ber_auditlog_memuat_verifiedByName', async () => {
      const { service, settle } = buildWasteService(prisma);
      const k = await makeKomunitas(prisma);
      const pengurus = await makeUser(prisma);
      const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const petugas = await makeUser(prisma);
      const pt = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
      const anggota = await makeUser(prisma);
      const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
      const pengurusAuth = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);

      // 1) Verifikasi baru -> metadata.verification + AuditLog
      const txNew = await makeDeposit(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        status: 'SUBMITTED',
        totalValue: 5000
      });
      const verified = await service.updateStatus(txNew.id, 'VERIFIED', pengurusAuth);
      await settle();
      assert.equal(verified.verifiedByName, pengurus.name);
      const detail = await service.findOne(txNew.id, pengurusAuth);
      assert.equal(detail.verifiedByName, pengurus.name);

      // 2) Setoran VERIFIED lama tanpa metadata.verification -> fallback ke AuditLog
      const txLegacy = await makeDeposit(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        status: 'VERIFIED',
        totalValue: 5000
      });
      await prisma.auditLog.create({
        data: {
          actorId: pengurus.id,
          action: 'WASTE_TRANSACTION_STATUS_CHANGED',
          entityType: 'WasteTransaction',
          entityId: txLegacy.id,
          diff: { from: 'SUBMITTED', to: 'VERIFIED', reason: null }
        }
      });
      const legacyDetail = await service.findOne(txLegacy.id, pengurusAuth);
      assert.equal(legacyDetail.verifiedByName, pengurus.name);
    });
  });

  describe('No. 91: poin setoran ditulis atomik di dalam transaksi verifikasi', () => {
    it('poin_langsung_ada_tanpa_event_dan_batal_bersama_jika_transaksi_gagal', async () => {
      const { service, savings } = buildWasteService(prisma, { ledgerWrite: true });
      const k = await makeKomunitas(prisma);
      const pengurus = await makeUser(prisma);
      const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const petugas = await makeUser(prisma);
      const pt = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
      const anggota = await makeUser(prisma);
      const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
      const pengurusAuth = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 3000 });

      // 1) Verifikasi sukses -> poin EARN langsung tersimpan dalam transaksi yang sama (tanpa settle event).
      const okTx = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        lines: [{ catalogItemId: item.id, qty: 2, unitPrice: 3000 }]
      });
      const res = await service.updateStatus(okTx.id, 'VERIFIED', pengurusAuth);
      assert.ok(res.pointsAwarded > 0, 'verifikasi harus memberi poin');
      const earnRows = await prisma.pointsLedgerEntry.findMany({ where: { transactionId: okTx.id, type: 'EARN' } });
      assert.equal(earnRows.length, 1, 'tepat 1 baris EARN langsung tersedia begitu verifikasi selesai');
      assert.equal(earnRows[0].points, res.pointsAwarded);

      // 2) Bila langkah setelah awardPoints (savings.appendEntry) gagal -> transaksi rollback & 0 baris EARN tersisa.
      const failTx = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        lines: [{ catalogItemId: item.id, qty: 2, unitPrice: 3000 }]
      });
      const origAppend = savings.appendEntry.bind(savings);
      savings.appendEntry = async () => {
        throw new Error('Simulasi gagal tulis tabungan di tengah transaksi');
      };
      try {
        await assert.rejects(service.updateStatus(failTx.id, 'VERIFIED', pengurusAuth), /Simulasi gagal/);
      } finally {
        savings.appendEntry = origAppend;
      }
      const afterFail = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: failTx.id } });
      assert.equal(afterFail.status, 'SUBMITTED', 'status harus tetap SUBMITTED setelah rollback');
      const failEarn = await prisma.pointsLedgerEntry.findMany({ where: { transactionId: failTx.id, type: 'EARN' } });
      assert.equal(failEarn.length, 0, 'tidak boleh ada baris EARN tersisa jika transaksi gagal');
    });
  });

  describe('No. 14: skrip bereskan-earn-ganda membalik poin EARN pada setoran non-VERIFIED lewat PointsWalletService', () => {
    it('dry_run_tidak_menulis_dan_apply_membalik_saldo_serta_mencatat_audit', async () => {
      const wallet = new PointsWalletService(prisma);
      const k = await makeKomunitas(prisma);
      const petugas = await makeUser(prisma);
      const pt = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
      const anggota = await makeUser(prisma);
      const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');

      const submittedTx = await makeDeposit(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        status: 'SUBMITTED',
        totalValue: 5000
      });
      await wallet.awardPoints(am.id, 50, 'EARN keliru sebelum verifikasi', submittedTx.id);
      assert.equal((await wallet.getBalance(am.id)).balance, 50);

      const dry = await cleanDuplicateEarn(prisma, wallet, false);
      assert.ok(dry.nonVerifiedTransactions >= 1);
      assert.equal((await wallet.getBalance(am.id)).balance, 50, 'dry-run tidak boleh mengubah saldo');

      const applied = await cleanDuplicateEarn(prisma, wallet, true);
      assert.ok(applied.entriesCleaned >= 1);
      assert.equal((await wallet.getBalance(am.id)).balance, 0, 'saldo harus kembali 0 setelah koreksi ADJUST negatif');
      const remainingEarn = await prisma.pointsLedgerEntry.count({ where: { transactionId: submittedTx.id, type: 'EARN' } });
      assert.equal(remainingEarn, 0, 'baris EARN keliru harus sudah dilepas agar kunci unik aman');
      const audit = await prisma.auditLog.findFirst({
        where: { action: 'POINTS_DUPLICATE_EARN_CLEANED', entityId: submittedTx.id }
      });
      assert.ok(audit, 'AuditLog pembersihan harus tercatat');
      await prisma.auditLog.deleteMany({ where: { entityId: submittedTx.id } });
    });
  });

  describe('No. 38 (kunci DB): satu setoran maksimal satu catatan poin EARN', () => {
    it('earn_kedua_untuk_transaksi_sama_ditolak_409_dan_earn_tanpa_transaksi_tetap_boleh', async () => {
      const wallet = new PointsWalletService(prisma);
      const k = await makeKomunitas(prisma);
      const petugas = await makeUser(prisma);
      const pt = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
      const anggota = await makeUser(prisma);
      const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
      const tx = await makeDeposit(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        status: 'VERIFIED',
        totalValue: 5000
      });

      await wallet.awardPoints(am.id, 20, 'EARN pertama', tx.id);
      await assert.rejects(
        wallet.awardPoints(am.id, 20, 'EARN ganda', tx.id),
        (err: { status?: number; message?: string }) => err.status === 409 && /sudah pernah dicatat/i.test(err.message ?? '')
      );
      const count = await prisma.pointsLedgerEntry.count({ where: { transactionId: tx.id, type: 'EARN' } });
      assert.equal(count, 1);

      // Poin tanpa transactionId (mis. event) tetap boleh berkali-kali.
      await wallet.awardPoints(am.id, 10, 'Event 1', null);
      await wallet.awardPoints(am.id, 15, 'Event 2', null);
      assert.equal((await wallet.getBalance(am.id)).balance, 45);
    });
  });

  describe('No. 31: indeks unik email tanpa beda huruf (lower(email))', () => {
    it('insert_email_beda_huruf_ditolak_unik_database', async () => {
      const u1 = await makeUser(prisma);
      await assert.rejects(
        prisma.user.create({
          data: {
            email: u1.email.toUpperCase(),
            name: 'Duplikat Huruf Besar',
            passwordHash: 'hash',
            status: 'ACTIVE'
          }
        }),
        (err: { code?: string }) => err.code === 'P2002'
      );
    });
  });

  describe('No. 39: soft-delete setoran (deletedAt)', () => {
    it('setoran_dihapus_tetap_ada_di_db_hilang_dari_daftar_detail_peringkat_dan_koreksi_tetap_menunjuk', async () => {
      const { service, savings } = buildWasteService(prisma, { ledgerWrite: true });
      const leaderboard = new LeaderboardService(prisma);
      const k = await makeKomunitas(prisma);
      const pengurus = await makeUser(prisma);
      const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const petugas = await makeUser(prisma);
      const pt = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
      const anggota = await makeUser(prisma);
      const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
      const pengurusAuth = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 4000 });

      const tx = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pt.id,
        anggotaMembershipId: am.id,
        lines: [{ catalogItemId: item.id, qty: 3, unitPrice: 4000 }]
      });
      await service.updateStatus(tx.id, 'VERIFIED', pengurusAuth);
      assert.equal((await savings.getBalance(am.id)).balance, 12000);
      assert.equal((await savings.getBalance(am.id)).verifiedDepositCount, 1);

      await service.remove(tx.id, pengurusAuth);

      // 1) Baris DB tetap ada dengan deletedAt terisi (bukan hard-delete).
      const row = await prisma.wasteTransaction.findUnique({ where: { id: tx.id } });
      assert.ok(row !== null, 'baris setoran harus tetap ada di DB');
      assert.ok(row!.deletedAt !== null, 'deletedAt harus terisi');

      // 2) Hilang dari detail & daftar.
      await assert.rejects(service.findOne(tx.id, pengurusAuth), (err: { status?: number }) => err.status === 404);
      const list = await service.findMany({ komunitasId: k.id }, pengurusAuth);
      assert.equal(
        list.items.some((i) => i.id === tx.id),
        false
      );

      // 3) Peringkat tidak lagi menghitung berat setoran yang dihapus.
      const profile = await leaderboard.getAnggotaProfile(pengurusAuth, am.id);
      assert.equal(profile.totalWeightKg, 0);
      assert.equal(profile.transactionCount, 0);

      // 4) KOREKSI tabungan tetap menunjuk sourceTransactionId & saldo bersih 0 serta verifiedDepositCount 0.
      const koreksi = await prisma.savingsLedgerEntry.findFirst({
        where: { membershipId: am.id, type: 'KOREKSI', sourceTransactionId: tx.id }
      });
      assert.ok(koreksi, 'baris KOREKSI harus tetap menunjuk sourceTransactionId');
      assert.equal(Number(koreksi!.amount), -12000);
      const balAfter = await savings.getBalance(am.id);
      assert.equal(balAfter.balance, 0);
      assert.equal(balAfter.verifiedDepositCount, 0);
    });
  });

  describe('No. 41: item katalog dimatikan manual tidak hidup lagi saat sinkronisasi fasilitas', () => {
    it('sync_fasilitas_menghidupkan_item_arsip_otomatis_tetapi_membiarkan_item_dimatikan_manual_tetap_ARCHIVED', async () => {
      const catalog = new WasteCatalogService(prisma);
      const k = await makeKomunitas(prisma);
      const pengurus = await makeUser(prisma);
      const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const pengurusAuth = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);

      const manualItem = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 3000 });
      const autoItem = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 3500 });

      // Pengurus menonaktifkan manualItem secara manual.
      await catalog.update(manualItem.id, { status: 'ARCHIVED' }, pengurusAuth);
      const manualAfterDisable = await prisma.wasteCatalogItem.findUniqueOrThrow({ where: { id: manualItem.id } });
      assert.equal(manualAfterDisable.status, 'ARCHIVED');
      assert.ok(manualAfterDisable.manuallyDisabledAt !== null);

      // Fasilitas PLASTIK dimatikan lalu dinyalakan kembali.
      await catalog.syncCatalogWithFacilities(k.id, []);
      await catalog.syncCatalogWithFacilities(k.id, ['PLASTIK']);

      const manualFinal = await prisma.wasteCatalogItem.findUniqueOrThrow({ where: { id: manualItem.id } });
      const autoFinal = await prisma.wasteCatalogItem.findUniqueOrThrow({ where: { id: autoItem.id } });
      assert.equal(manualFinal.status, 'ARCHIVED', 'item yang dimatikan manual harus tetap ARCHIVED');
      assert.equal(autoFinal.status, 'ACTIVE', 'item yang diarsipkan karena fasilitas dimatikan tetap hidup kembali');
    });
  });

  describe('No. 43: pencatat setoran ditulis sesuai orang dan peran aktif (PENGURUS/PETUGAS)', () => {
    it('pengurus_mencatat_tercatat_sebagai_PENGURUS_dan_petugas_tercatat_sebagai_PETUGAS', async () => {
      const { service } = buildWasteService(prisma);
      const k = await makeKomunitas(prisma);
      const pengurus = await makeUser(prisma);
      const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const petugas = await makeUser(prisma);
      const pt = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
      const anggota = await makeUser(prisma);
      const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
      const pengurusAuth = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
      const petugasAuth = authUser(petugas.id, [{ membershipId: pt.id, komunitasId: k.id, role: 'PETUGAS' }]);
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 3000 });

      const byPengurus = await service.create(
        {
          komunitasId: k.id,
          anggotaMembershipId: am.id,
          recordedByMembershipId: pm.id,
          totalWeightKg: 2,
          lines: [{ catalogItemId: item.id, material: item.name, wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 3000 }]
        },
        pengurusAuth
      );
      assert.equal(byPengurus.recordedByName, pengurus.name);
      assert.equal(byPengurus.recordedByRole, 'PENGURUS');
      const rowP = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: byPengurus.id } });
      assert.equal(rowP.recordedByMembershipId, pm.id);

      const byPetugas = await service.create(
        {
          komunitasId: k.id,
          anggotaMembershipId: am.id,
          recordedByMembershipId: pt.id,
          totalWeightKg: 1,
          lines: [{ catalogItemId: item.id, material: item.name, wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 3000 }]
        },
        petugasAuth
      );
      assert.equal(byPetugas.recordedByName, petugas.name);
      assert.equal(byPetugas.recordedByRole, 'PETUGAS');
      const rowT = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: byPetugas.id } });
      assert.equal(rowT.recordedByMembershipId, pt.id);

      await prisma.wasteTransaction.deleteMany({ where: { id: { in: [byPengurus.id, byPetugas.id] } } });
    });
  });

  describe('No. 37: poin event hanya untuk peserta yang dicentang memenuhi syarat', () => {
    it('tanpa_peserta_tercentang_ditolak_400_dan_hanya_peserta_tercentang_yang_mendapat_poin', async () => {
      const emitted: { membershipId: string; points: number }[] = [];
      const emitter = new EventEmitter2();
      emitter.on('points.earn', (p: { membershipId: string; points: number }) => emitted.push(p));
      const eventsSvc = new EventsService(prisma, emitter, new PointRulesService(prisma));

      const k = await makeKomunitas(prisma);
      const pengurus = await makeUser(prisma);
      const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const a1 = await makeUser(prisma);
      const m1 = await makeMembership(prisma, a1.id, k.id, 'ANGGOTA');
      const a2 = await makeUser(prisma);
      const m2 = await makeMembership(prisma, a2.id, k.id, 'ANGGOTA');
      const pengurusAuth = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
      const a1Auth = authUser(a1.id, [{ membershipId: m1.id, komunitasId: k.id, role: 'ANGGOTA' }]);
      const a2Auth = authUser(a2.id, [{ membershipId: m2.id, komunitasId: k.id, role: 'ANGGOTA' }]);

      const ev = await prisma.event.create({
        data: { title: 'Event Uji No 37', description: 'Uji kualifikasi', startsAt: new Date(Date.now() + 86_400_000), pointsReward: 30 }
      });
      try {
        const p1 = await eventsSvc.register(ev.id, { membershipId: m1.id }, a1Auth);
        await eventsSvc.register(ev.id, { membershipId: m2.id }, a2Auth);

        // Anggota biasa tidak boleh menandai pemenuhan syarat.
        await assert.rejects(
          eventsSvc.setParticipantQualification(ev.id, p1.id, true, a1Auth),
          (err: { status?: number }) => err.status === 403
        );

        // L7 (audit 17 Des): kehadiran dan poin hanya setelah event mulai.
        await prisma.event.update({ where: { id: ev.id }, data: { startsAt: new Date(Date.now() - 60_000) } });
        // Belum ada peserta memenuhi syarat -> awardPoints ditolak 400.
        await assert.rejects(
          eventsSvc.awardPoints(ev.id),
          (err: { status?: number; message?: string }) => err.status === 400 && /memenuhi syarat/i.test(err.message ?? '')
        );

        // Pengurus mencentang hanya peserta pertama (p1).
        await eventsSvc.setParticipantQualification(ev.id, p1.id, true, pengurusAuth);
        const res = await eventsSvc.awardPoints(ev.id);
        assert.equal(res.awardedCount, 1);
        assert.deepEqual(
          emitted.map((e) => e.membershipId),
          [m1.id],
          'hanya peserta yang dicentang memenuhi syarat yang mendapat poin'
        );

        // Setelah poin dibagikan, status kualifikasi terkunci (400).
        await assert.rejects(
          eventsSvc.setParticipantQualification(ev.id, p1.id, false, pengurusAuth),
          (err: { status?: number }) => err.status === 400
        );
      } finally {
        await prisma.event.delete({ where: { id: ev.id } });
      }
    });
  });
});
