/**
 * Tes keputusan tim Batch 1 (area setoran & poin): No. 10, 11, 18, 19, 7.
 * Dijalankan ke rumahpilah_test dengan DATABASE_URL eksplisit.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { PrismaService } from '../prisma/prisma.service';
import { depositPoints, PointRulesService } from '../point-rules/point-rules.service';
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
import { UpdateWasteTransactionStatusDto } from './dto/update-waste-transaction-status.dto';
import { QrService } from '../qr/qr.service';

let prisma: PrismaService;
let waste: ReturnType<typeof buildWasteService>;

const DAY = 24 * 60 * 60 * 1000;

async function setupBasic() {
  const komunitas = await makeKomunitas(prisma);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const item = await makeCatalogItem(prisma, {
    komunitasId: komunitas.id,
    currentPrice: 3000,
    createdAt: new Date(Date.now() - 40 * DAY)
  });
  const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }]);
  const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]);
  const anggotaAuth = authUser(anggotaUser.id, [{ membershipId: anggota.id, komunitasId: komunitas.id, role: 'ANGGOTA' }]);
  return { komunitas, anggota, anggotaUser, pengurus, pengurusUser, petugas, petugasUser, item, petugasAuth, pengurusAuth, anggotaAuth };
}

describe('Keputusan tim Batch 1: setoran & poin', () => {
  before(async () => {
    prisma = await createTestPrisma();
    waste = buildWasteService(prisma, { ledgerWrite: false });
  });

  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  // ---------------- No. 10: hapus override poin manual ----------------
  describe('No. 10: poin dihitung otomatis tanpa override manual', () => {
    it('updateStatus_mengabaikan_poin_manual_dan_memakai_rumus_server', async () => {
      const s = await setupBasic();
      const rules = await new PointRulesService(prisma).get();
      const tx = await prisma.wasteTransaction.create({
        data: {
          komunitasId: s.komunitas.id,
          petugasMembershipId: s.petugas.id,
          anggotaMembershipId: s.anggota.id,
          wasteType: 'PLASTIK',
          status: 'SUBMITTED',
          totalWeightKg: 2,
          totalValue: 6000,
          lines: {
            create: [
              {
                catalogItemId: s.item.id,
                material: 'Botol plastik',
                wasteType: 'PLASTIK',
                direction: 'OUTPUT',
                qty: 2,
                uom: 'KG',
                unitPrice: 3000,
                subtotal: 6000
              }
            ]
          }
        }
      });
      trackDeposit(tx.id);

      const expected = depositPoints(2, rules);
      assert.notEqual(expected, 5000);

      // Kirim angka poin manual (5000) — harus diabaikan, poin tetap dari rumus server.
      const res = await (waste.service.updateStatus as (...args: unknown[]) => Promise<{ pointsAwarded: number }>)(
        tx.id,
        'VERIFIED',
        s.pengurusAuth,
        undefined,
        5000
      );
      await waste.settle();

      assert.equal(res.pointsAwarded, expected);
      const ledger = await prisma.pointsLedgerEntry.findMany({ where: { transactionId: tx.id, type: 'EARN' } });
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].points, expected);
      assert.ok(!ledger[0].description.includes('disesuaikan'), 'deskripsi tidak boleh menyebut poin disesuaikan');

      // DTO tidak lagi menerima properti `points` saat di-whitelist.
      const dto = plainToInstance(UpdateWasteTransactionStatusDto, { status: 'VERIFIED', points: 5000 });
      const errors = await validate(dto, { whitelist: true, forbidNonWhitelisted: true });
      assert.ok(
        errors.some((e) => e.property === 'points'),
        'DTO tidak boleh lagi mendeklarasikan field points'
      );
    });
  });

  // ---------------- No. 11: koreksi/hapus VERIFIED hanya pengurus/admin; staf dilarang ubah/hapus setoran sendiri; lindungi recordedByUserId ----------------
  describe('No. 11: hak koreksi/hapus VERIFIED, setoran sendiri, dan recordedByUserId', () => {
    it('petugas_ditolak_mengoreksi_dan_menghapus_setoran_VERIFIED', async () => {
      const s = await setupBasic();
      const tx = await waste.service.create(
        {
          komunitasId: s.komunitas.id,
          anggotaMembershipId: s.anggota.id,
          totalWeightKg: 2,
          lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 3000 }]
        } as never,
        s.petugasAuth
      );
      trackDeposit(tx.id);
      await waste.settle();
      assert.equal(tx.status, 'VERIFIED');

      // Petugas tidak boleh mengoreksi setoran VERIFIED
      await assert.rejects(
        waste.service.correctByStaff(
          tx.id,
          {
            totalWeightKg: 3,
            lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 3, uom: 'KG', unitPrice: 3000 }]
          } as never,
          s.petugasAuth
        ),
        (err: { status?: number }) => err.status === 403
      );

      // Petugas tidak boleh menghapus setoran VERIFIED
      await assert.rejects(waste.service.remove(tx.id, s.petugasAuth), (err: { status?: number }) => err.status === 403);

      // Pengurus tetap boleh mengoreksi lalu menghapus setoran VERIFIED anggota lain
      await waste.service.correctByStaff(
        tx.id,
        {
          totalWeightKg: 3,
          lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 3, uom: 'KG', unitPrice: 3000 }]
        } as never,
        s.pengurusAuth
      );
      await waste.service.remove(tx.id, s.pengurusAuth);
    });

    it('staf_ditolak_mengoreksi_atau_menghapus_setoran_atas_namanya_sendiri', async () => {
      const s = await setupBasic();
      // Petugas juga punya keanggotaan ANGGOTA di komunitas yang sama
      const petugasAsAnggota = await makeMembership(prisma, s.petugasUser.id, s.komunitas.id, 'ANGGOTA');
      const petugasDualAuth = authUser(s.petugasUser.id, [
        { membershipId: s.petugas.id, komunitasId: s.komunitas.id, role: 'PETUGAS' },
        { membershipId: petugasAsAnggota.id, komunitasId: s.komunitas.id, role: 'ANGGOTA' }
      ]);

      // Petugas mencatat setoran atas nama dirinya sendiri -> tertinggal SUBMITTED
      const ownSub = await waste.service.create(
        {
          komunitasId: s.komunitas.id,
          anggotaMembershipId: petugasAsAnggota.id,
          totalWeightKg: 1,
          lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 3000 }]
        } as never,
        petugasDualAuth
      );
      trackDeposit(ownSub.id);
      assert.equal(ownSub.status, 'SUBMITTED');

      // Petugas tidak boleh mengoreksi atau menghapus setoran atas namanya sendiri (bahkan saat SUBMITTED)
      await assert.rejects(
        waste.service.correctByStaff(
          ownSub.id,
          {
            totalWeightKg: 2,
            lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 3000 }]
          } as never,
          petugasDualAuth
        ),
        (err: { status?: number }) => err.status === 403
      );
      await assert.rejects(waste.service.remove(ownSub.id, petugasDualAuth), (err: { status?: number }) => err.status === 403);

      // Pengurus juga punya keanggotaan ANGGOTA; setelah diverifikasi Petugas, Pengurus tidak boleh mengoreksi/menghapus setorannya sendiri
      const pengurusAsAnggota = await makeMembership(prisma, s.pengurusUser.id, s.komunitas.id, 'ANGGOTA');
      const pengurusDualAuth = authUser(s.pengurusUser.id, [
        { membershipId: s.pengurus.id, komunitasId: s.komunitas.id, role: 'PENGURUS' },
        { membershipId: pengurusAsAnggota.id, komunitasId: s.komunitas.id, role: 'ANGGOTA' }
      ]);
      const pengurusTx = await waste.service.create(
        {
          komunitasId: s.komunitas.id,
          anggotaMembershipId: pengurusAsAnggota.id,
          totalWeightKg: 1,
          lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 3000 }]
        } as never,
        s.petugasAuth
      );
      trackDeposit(pengurusTx.id);
      await waste.settle();
      assert.equal(pengurusTx.status, 'VERIFIED');

      await assert.rejects(
        waste.service.correctByStaff(
          pengurusTx.id,
          {
            totalWeightKg: 2,
            lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 3000 }]
          } as never,
          pengurusDualAuth
        ),
        (err: { status?: number }) => err.status === 403
      );
      await assert.rejects(waste.service.remove(pengurusTx.id, pengurusDualAuth), (err: { status?: number }) => err.status === 403);
    });

    it('koreksi_tidak_boleh_menimpa_metadata_recordedByUserId', async () => {
      const s = await setupBasic();
      const tx = await waste.service.create(
        {
          komunitasId: s.komunitas.id,
          anggotaMembershipId: s.anggota.id,
          totalWeightKg: 1,
          lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 3000 }]
        } as never,
        s.petugasAuth
      );
      trackDeposit(tx.id);
      await waste.settle();

      await waste.service.correctByStaff(
        tx.id,
        {
          totalWeightKg: 2,
          lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 3000 }],
          metadata: { recordedByUserId: 'user-palsu', correctionReason: 'Salah timbang' }
        } as never,
        s.pengurusAuth
      );

      const stored = await prisma.wasteTransaction.findUniqueOrThrow({ where: { id: tx.id } });
      const meta = stored.metadata as Record<string, unknown>;
      assert.equal(meta.recordedByUserId, s.petugasUser.id, 'recordedByUserId asli harus dipertahankan');
      assert.equal(meta.correctionReason, 'Salah timbang');
    });
  });

  // ---------------- No. 18: tolak setoran dari anggota komunitas lain ----------------
  describe('No. 18: setoran dari anggota komunitas lain ditolak', () => {
    it('create_menolak_anggota_dari_komunitas_lain_400_tanpa_menulis', async () => {
      const s = await setupBasic();
      const otherKomunitas = await makeKomunitas(prisma);
      const foreignUser = await makeUser(prisma);
      const foreignAnggota = await makeMembership(prisma, foreignUser.id, otherKomunitas.id, 'ANGGOTA');

      await assert.rejects(
        waste.service.create(
          {
            komunitasId: s.komunitas.id,
            anggotaMembershipId: foreignAnggota.id,
            totalWeightKg: 2,
            lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 3000 }]
          } as never,
          s.petugasAuth
        ),
        (err: { status?: number; message?: string }) => err.status === 400 && /bukan anggota komunitas ini/i.test(err.message ?? '')
      );

      assert.equal(await prisma.wasteTransaction.count({ where: { komunitasId: s.komunitas.id } }), 0);
    });

    it('qr_scan_menolak_kode_anggota_komunitas_lain_400', async () => {
      const s = await setupBasic();
      const otherKomunitas = await makeKomunitas(prisma);
      const foreignUser = await makeUser(prisma);
      const foreignAnggota = await makeMembership(prisma, foreignUser.id, otherKomunitas.id, 'ANGGOTA');
      const qr = new QrService(prisma);

      await assert.rejects(
        qr.scan(foreignAnggota.memberCode!, s.komunitas.id),
        (err: { status?: number; message?: string }) => err.status === 400 && /komunitas lain/i.test(err.message ?? '')
      );

      // Kode anggota komunitas sendiri tetap berhasil
      const own = await qr.scan(s.anggota.memberCode!, s.komunitas.id);
      assert.equal(own.membershipId, s.anggota.id);
      assert.equal(own.isGuest, false);
    });

    it('createSelfReport_menolak_komunitas_lain_403', async () => {
      const s = await setupBasic();
      const otherKomunitas = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: otherKomunitas.id }, data: { selfReportEnabled: true } });
      const otherPetugasUser = await makeUser(prisma);
      await makeMembership(prisma, otherPetugasUser.id, otherKomunitas.id, 'PETUGAS');
      await assert.rejects(
        waste.service.createSelfReport(
          {
            komunitasId: otherKomunitas.id,
            totalWeightKg: 1,
            lines: [{ material: 'Plastik', wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 3000 }]
          } as never,
          s.anggotaAuth
        ),
        (err: { status?: number; message?: string }) => err.status === 403 && /bukan anggota/i.test(err.message ?? '')
      );
    });
  });

  // ---------------- No. 19: detail setoran hanya pemilik, petugas, pengurus, dan admin + audit #7 catalogItem ----------------
  describe('No. 19: detail setoran tidak bisa dibaca sesama anggota', () => {
    it('sesama_anggota_sekomunitas_ditolak_403_pada_findOne_dan_getLogs', async () => {
      const s = await setupBasic();
      const peerUser = await makeUser(prisma);
      const peer = await makeMembership(prisma, peerUser.id, s.komunitas.id, 'ANGGOTA');
      const peerAuth = authUser(peerUser.id, [{ membershipId: peer.id, komunitasId: s.komunitas.id, role: 'ANGGOTA' }]);

      const tx = await waste.service.create(
        {
          komunitasId: s.komunitas.id,
          anggotaMembershipId: s.anggota.id,
          totalWeightKg: 2,
          lines: [{ catalogItemId: s.item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 3000 }]
        } as never,
        s.petugasAuth
      );
      trackDeposit(tx.id);
      await waste.settle();

      // Sesama ANGGOTA sekomunitas ditolak 403 di findOne & getLogs
      await assert.rejects(waste.service.findOne(tx.id, peerAuth), (err: { status?: number }) => err.status === 403);
      await assert.rejects(waste.service.getLogs(tx.id, peerAuth), (err: { status?: number }) => err.status === 403);

      // Pemilik, petugas, pengurus, dan admin global tetap boleh membaca
      const ownDetail = await waste.service.findOne(tx.id, s.anggotaAuth);
      assert.equal(ownDetail.id, tx.id);
      await waste.service.getLogs(tx.id, s.anggotaAuth);
      await waste.service.findOne(tx.id, s.petugasAuth);
      await waste.service.findOne(tx.id, s.pengurusAuth);
      const adminAuth = authUser(s.pengurusUser.id, [], 'SUPER_ADMIN');
      await waste.service.findOne(tx.id, adminAuth);

      // Audit #7: catalogItem pada baris hanya memuat field ringkas (tidak bocor sourceRef/priceTiers/currentPrice)
      const ci = ownDetail.lines[0].catalogItem as Record<string, unknown> | null;
      assert.ok(ci, 'catalogItem tetap ada');
      assert.equal('sourceRef' in ci, false, 'sourceRef tidak boleh dikirim');
      assert.equal('priceTiers' in ci, false, 'priceTiers tidak boleh dikirim');
      assert.equal('currentPrice' in ci, false, 'currentPrice internal tidak boleh dikirim');
      assert.ok('sku' in ci && 'name' in ci, 'sku dan name tetap tersedia untuk UI');
    });
  });

  // ---------------- No. 7: hapus pembulatan Rp 100 ----------------
  describe('No. 7: nilai rupiah dipakai persis tanpa pembulatan Rp 100', () => {
    it('rupiahValue_dan_setCashPaid_memakai_nilai_persis_17250_bukan_17300', async () => {
      const s = await setupBasic();
      const itemRp = await makeCatalogItem(prisma, {
        komunitasId: s.komunitas.id,
        currentPrice: 3450,
        createdAt: new Date(Date.now() - 40 * DAY)
      });

      const tx = await waste.service.create(
        {
          komunitasId: s.komunitas.id,
          anggotaMembershipId: s.anggota.id,
          totalWeightKg: 5,
          lines: [{ catalogItemId: itemRp.id, material: 'Kardus', wasteType: 'KERTAS', qty: 5, uom: 'KG', unitPrice: 3450 }]
        } as never,
        s.petugasAuth
      );
      trackDeposit(tx.id);
      await waste.settle();

      assert.equal(tx.totalValue, 17250);
      assert.equal(tx.rupiahValue, 17250, 'rupiahValue tidak boleh dibulatkan ke Rp 17.300');

      const paid = await waste.service.setCashPaid(tx.id, true, s.pengurusAuth);
      assert.equal(paid.cashPaidAmount, 17250, 'cashPaidAmount tidak boleh dibulatkan ke Rp 17.300');
      assert.equal(paid.rupiahValue, 17250);
    });
  });
});
