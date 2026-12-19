/**
 * Tes keputusan tim Batch 1 (area komunitas & operasi): No. 21, 22, 24, 15, 17.
 * Dijalankan ke rumahpilah_test dengan DATABASE_URL eksplisit.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../prisma/prisma.service';
import type { AuthService } from '../auth/auth.service';
import { NotificationsService } from '../notifications/notifications.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { MarketProductsService } from '../market/market-products.service';
import { MarketOrdersService } from '../market/market-orders.service';
import { QrService } from '../qr/qr.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { MediaService } from '../media/media.service';
import { KomunitasService } from './komunitas.service';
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
let komunitasService: KomunitasService;

describe('Keputusan tim Batch 1: komunitas & akses', () => {
  before(async () => {
    prisma = await createTestPrisma();
    const authStub = {
      assertStillGlobalAdmin: async () => undefined
    } as unknown as AuthService;
    komunitasService = new KomunitasService(prisma, authStub, new NotificationsService(prisma), new WasteCatalogService(prisma));
  });

  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  // ---------------- No. 21: daftar anggota hanya untuk anggota komunitas itu atau admin ----------------
  describe('No. 21: orang luar tidak bisa melihat daftar nama anggota', () => {
    it('listPublicMembers_menolak_403_untuk_pengguna_yang_belum_bergabung', async () => {
      const k = await makeKomunitas(prisma);
      const memberUser = await makeUser(prisma);
      const member = await makeMembership(prisma, memberUser.id, k.id, 'ANGGOTA');
      const outsiderUser = await makeUser(prisma);

      const outsiderAuth = authUser(outsiderUser.id, []);
      const memberAuth = authUser(memberUser.id, [{ membershipId: member.id, komunitasId: k.id, role: 'ANGGOTA' }]);
      const adminAuth = authUser(outsiderUser.id, [], 'SUPER_ADMIN');

      // Orang luar (bukan anggota komunitas ini) harus ditolak 403
      await assert.rejects(
        (komunitasService.listPublicMembers as (id: string, viewer?: unknown) => Promise<unknown>)(k.id, outsiderAuth),
        (err: { status?: number }) => err.status === 403
      );

      // Anggota komunitas itu dan admin global tetap boleh melihat daftar anggota
      const forMember = await (komunitasService.listPublicMembers as (id: string, viewer?: unknown) => Promise<unknown[]>)(
        k.id,
        memberAuth
      );
      assert.equal(forMember.length, 1);

      const forAdmin = await (komunitasService.listPublicMembers as (id: string, viewer?: unknown) => Promise<unknown[]>)(k.id, adminAuth);
      assert.equal(forAdmin.length, 1);
    });
  });

  // ---------------- No. 22: komunitas dibekukan blokir setoran, verifikasi, Pasar; penarikan tabungan tetap boleh ----------------
  describe('No. 22: efek komunitas dibekukan (suspended)', () => {
    it('komunitas_dibekukan_memblokir_setoran_verifikasi_qr_pasar_dan_penarikan_tabungan', async () => {
      const k = await makeKomunitas(prisma, 0);
      const anggotaUser = await makeUser(prisma);
      const anggota = await makeMembership(prisma, anggotaUser.id, k.id, 'ANGGOTA');
      const petugasUser = await makeUser(prisma);
      const petugas = await makeMembership(prisma, petugasUser.id, k.id, 'PETUGAS');
      const pengurusUser = await makeUser(prisma);
      const pengurus = await makeMembership(prisma, pengurusUser.id, k.id, 'PENGURUS');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 3000 });

      const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: k.id, role: 'PETUGAS' }]);
      const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: k.id, role: 'PENGURUS' }]);
      const anggotaAuth = authUser(anggotaUser.id, [{ membershipId: anggota.id, komunitasId: k.id, role: 'ANGGOTA' }]);

      const waste = buildWasteService(prisma, { ledgerWrite: true });
      const mediaStub = { isOwnMediaUrl: () => true } as unknown as MediaService;
      const marketProducts = new MarketProductsService(prisma, mediaStub);
      const marketOrders = new MarketOrdersService(prisma, new NotificationsService(prisma), komunitasService);
      const qr = new QrService(prisma);

      const pendingTx = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.id,
        anggotaMembershipId: anggota.id,
        lines: [{ catalogItemId: item.id, qty: 2, unitPrice: 3000 }],
        status: 'SUBMITTED'
      });
      const product = await marketProducts.create(pengurusAuth, k.id, {
        name: 'Tas Daur Ulang',
        category: 'OLAHAN',
        unit: 'pcs',
        price: 15000,
        stock: 5,
        status: 'ACTIVE'
      } as never);
      const pendingOrder = await marketOrders.create(anggotaAuth, k.id, {
        idempotencyKey: 'key_before_suspend_1',
        items: [{ productId: product.id, qty: 1 }]
      } as never);
      await prisma.$transaction((tx) =>
        waste.savings.appendEntry(tx, {
          membershipId: anggota.id,
          type: 'SALDO_AWAL',
          amount: 20000,
          performedByUserId: pengurusUser.id
        })
      );

      // Bekukan komunitas
      await prisma.komunitas.update({ where: { id: k.id }, data: { suspendedAt: new Date() } });

      try {
        // 1) Setoran baru & QR scan ditolak 403
        await assert.rejects(
          waste.service.create(
            {
              komunitasId: k.id,
              anggotaMembershipId: anggota.id,
              totalWeightKg: 1,
              lines: [{ catalogItemId: item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 3000 }]
            } as never,
            petugasAuth
          ),
          (err: { status?: number }) => err.status === 403
        );
        await assert.rejects(qr.scan(anggota.memberCode!, k.id), (err: { status?: number }) => err.status === 403);

        // 2) Verifikasi, koreksi, hapus setoran ditolak 403
        await assert.rejects(
          waste.service.updateStatus(pendingTx.id, 'VERIFIED', pengurusAuth),
          (err: { status?: number }) => err.status === 403
        );
        await assert.rejects(
          waste.service.correctByStaff(
            pendingTx.id,
            {
              totalWeightKg: 3,
              lines: [{ catalogItemId: item.id, material: 'Plastik', wasteType: 'PLASTIK', qty: 3, uom: 'KG', unitPrice: 3000 }]
            } as never,
            pengurusAuth
          ),
          (err: { status?: number }) => err.status === 403
        );
        await assert.rejects(waste.service.remove(pendingTx.id, pengurusAuth), (err: { status?: number }) => err.status === 403);

        // 3) Pasar: produk baru, edit produk, pesanan baru, dan proses pesanan ditolak 403
        await assert.rejects(
          marketProducts.create(pengurusAuth, k.id, {
            name: 'Produk Baru',
            category: 'OLAHAN',
            unit: 'pcs',
            price: 10000,
            stock: 1,
            status: 'ACTIVE'
          } as never),
          (err: { status?: number }) => err.status === 403
        );
        await assert.rejects(
          marketOrders.create(anggotaAuth, k.id, {
            idempotencyKey: 'key_suspended_1234',
            items: [{ productId: product.id, qty: 1 }]
          } as never),
          (err: { status?: number }) => err.status === 403
        );
        await assert.rejects(
          marketOrders.changeStatus(pengurusAuth, pendingOrder.id, { status: 'CONFIRMED' } as never),
          (err: { status?: number }) => err.status === 403
        );

        // 4) Pengurus tahap 2 (keputusan pemilik 10 Des): penarikan tabungan KINI terkunci (423); membaca saldo tetap boleh.
        await assert.rejects(
          waste.savings.withdraw(pengurusAuth, anggota.id, { amount: 5000, requestId: crypto.randomUUID() }),
          (err: { status?: number }) => err.status === 423
        );
        assert.equal((await waste.savings.getBalance(anggota.id)).balance, 20000);
      } finally {
        await prisma.marketOrder.deleteMany({ where: { komunitasId: k.id } });
        await prisma.marketProduct.deleteMany({ where: { komunitasId: k.id } });
        await prisma.wasteTransaction.deleteMany({ where: { komunitasId: k.id } });
      }
    });
  });

  // ---------------- No. 24: blokir hapus komunitas jika ada saldo/pesanan berjalan; beri notifikasi ke anggota ----------------
  describe('No. 24: hapus komunitas dicegah bila masih ada saldo atau pesanan berjalan + notifikasi anggota', () => {
    it('menolak_hapus_jika_ada_saldo_tabungan_saldo_poin_atau_pesanan_pasar_lalu_berhasil_dan_notifikasi_anggota', async () => {
      const k = await makeKomunitas(prisma, 0);
      const adminUser = await makeUser(prisma);
      const adminAuth = authUser(adminUser.id, [], 'SUPER_ADMIN');
      const anggotaUser = await makeUser(prisma);
      const anggota = await makeMembership(prisma, anggotaUser.id, k.id, 'ANGGOTA');
      const pengurusUser = await makeUser(prisma);
      await makeMembership(prisma, pengurusUser.id, k.id, 'PENGURUS');
      const pengurusAuth = authUser(pengurusUser.id, [
        {
          membershipId: (await prisma.komunitasMembership.findFirstOrThrow({ where: { komunitasId: k.id, role: 'PENGURUS' } })).id,
          komunitasId: k.id,
          role: 'PENGURUS'
        }
      ]);
      const anggotaAuth = authUser(anggotaUser.id, [{ membershipId: anggota.id, komunitasId: k.id, role: 'ANGGOTA' }]);

      const waste = buildWasteService(prisma, { ledgerWrite: true });
      const mediaStub = { isOwnMediaUrl: () => true } as unknown as MediaService;
      const marketProducts = new MarketProductsService(prisma, mediaStub);
      const marketOrders = new MarketOrdersService(prisma, new NotificationsService(prisma), komunitasService);

      // 1) Masih ada saldo tabungan > 0 -> ditolak 400
      await prisma.$transaction((tx) =>
        waste.savings.appendEntry(tx, {
          membershipId: anggota.id,
          type: 'SALDO_AWAL',
          amount: 10000,
          performedByUserId: adminUser.id
        })
      );
      await assert.rejects(
        komunitasService.softDelete(k.id, { reason: 'Uji tutup' }, adminAuth),
        (err: { status?: number; message?: string }) => err.status === 400 && /saldo tabungan/i.test(err.message ?? '')
      );
      // Kosongkan saldo tabungan (tarik semua)
      await waste.savings.withdraw(pengurusAuth, anggota.id, { amount: 10000, requestId: crypto.randomUUID() });

      // 2) Masih ada saldo poin > 0 -> ditolak 400
      await prisma.pointsLedgerEntry.create({
        data: { membershipId: anggota.id, type: 'EARN', points: 50, balanceAfter: 50, description: 'Poin uji' }
      });
      await assert.rejects(
        komunitasService.softDelete(k.id, { reason: 'Uji tutup' }, adminAuth),
        (err: { status?: number; message?: string }) => err.status === 400 && /saldo poin/i.test(err.message ?? '')
      );
      // Nolkan saldo poin
      await prisma.pointsLedgerEntry.create({
        data: { membershipId: anggota.id, type: 'ADJUST', points: -50, balanceAfter: 0, description: 'Penyesuaian uji' }
      });

      // 3) Masih ada pesanan Pasar berjalan (PENDING) -> ditolak 400
      const product = await marketProducts.create(pengurusAuth, k.id, {
        name: 'Kompos Uji',
        category: 'OLAHAN',
        unit: 'kg',
        price: 5000,
        stock: 5,
        status: 'ACTIVE'
      } as never);
      const order = await marketOrders.create(anggotaAuth, k.id, {
        idempotencyKey: 'key_delete_guard_1',
        items: [{ productId: product.id, qty: 1 }]
      } as never);
      await assert.rejects(
        komunitasService.softDelete(k.id, { reason: 'Uji tutup' }, adminAuth),
        (err: { status?: number; message?: string }) => err.status === 400 && /pesanan/i.test(err.message ?? '')
      );
      // Batalkan pesanan sehingga tidak ada lagi yang berjalan
      await marketOrders.changeStatus(anggotaAuth, order.id, { status: 'CANCELLED' } as never);

      // 4) Setelah saldo 0 dan tidak ada pesanan berjalan -> softDelete berhasil dan mengirim notifikasi ke anggota aktif
      const res = await komunitasService.softDelete(k.id, { reason: 'Komunitas bubar' }, adminAuth);
      assert.equal(res.deleted, true);

      const notifAnggota = await prisma.notification.findMany({ where: { userId: anggotaUser.id, type: 'SYSTEM' } });
      const notifPengurus = await prisma.notification.findMany({ where: { userId: pengurusUser.id, type: 'SYSTEM' } });
      assert.ok(notifAnggota.length >= 1, 'anggota harus menerima notifikasi penghapusan komunitas');
      assert.ok(notifPengurus.length >= 1, 'pengurus harus menerima notifikasi penghapusan komunitas');

      await prisma.marketOrder.deleteMany({ where: { komunitasId: k.id } });
      await prisma.marketProduct.deleteMany({ where: { komunitasId: k.id } });
    });
  });

  // ---------------- No. 15: admin ubah keanggotaan hanya menonaktifkan, tidak pernah hapus permanen ----------------
  describe('No. 15: setUserMembership tidak pernah menghapus permanen keanggotaan', () => {
    it('memindahkan_atau_melepas_keanggotaan_menonaktifkan_bukan_menghapus_dan_menjaga_ledger', async () => {
      const k1 = await makeKomunitas(prisma, 0);
      const k2 = await makeKomunitas(prisma, 0);
      const adminUser = await makeUser(prisma);
      const user = await makeUser(prisma);
      const m1 = await makeMembership(prisma, user.id, k1.id, 'ANGGOTA');
      const waste = buildWasteService(prisma, { ledgerWrite: true });

      // Buat saldo tabungan (FK Restrict) dan riwayat poin TANPA setoran (dulu setUserMembership mencoba DELETE -> 500 / cascade hapus poin).
      await prisma.$transaction((tx) =>
        waste.savings.appendEntry(tx, {
          membershipId: m1.id,
          type: 'SALDO_AWAL',
          amount: 12000,
          performedByUserId: adminUser.id
        })
      );
      await prisma.pointsLedgerEntry.create({
        data: { membershipId: m1.id, type: 'EARN', points: 25, balanceAfter: 25, description: 'Poin awal uji' }
      });

      // Pindahkan ke komunitas k2 -> m1 harus tetap ada dengan status INACTIVE (bukan terhapus)
      await komunitasService.setUserMembership(user.id, k2.id, 'ANGGOTA', adminUser.id);
      const m1After = await prisma.komunitasMembership.findUnique({ where: { id: m1.id } });
      assert.ok(m1After, 'baris keanggotaan lama tidak boleh dihapus permanen');
      assert.equal(m1After.status, 'INACTIVE');
      assert.equal((await waste.savings.getBalance(m1.id)).balance, 12000, 'buku tabungan lama tetap utuh');
      assert.equal(await prisma.pointsLedgerEntry.count({ where: { membershipId: m1.id } }), 1, 'riwayat poin lama tetap utuh');

      // Lepas semua keanggotaan (komunitasId = null) -> keanggotaan k2 juga hanya dinonaktifkan
      await komunitasService.setUserMembership(user.id, null, null, adminUser.id);
      const m2After = await prisma.komunitasMembership.findFirst({ where: { userId: user.id, komunitasId: k2.id, role: 'ANGGOTA' } });
      assert.ok(m2After, 'baris keanggotaan k2 tidak boleh dihapus permanen');
      assert.equal(m2After.status, 'INACTIVE');
    });
  });

  // ---------------- No. 17: boleh >1 pengurus; pengurus tidak bisa menonaktifkan/mengeluarkan dirinya sendiri ----------------
  describe('No. 17: boleh banyak pengurus dan cegah menonaktifkan diri sendiri', () => {
    it('pengurus_tidak_boleh_menonaktifkan_atau_mengeluarkan_peran_pengurus_milik_sendiri', async () => {
      const k = await makeKomunitas(prisma, 0);
      const p1User = await makeUser(prisma);
      const p1 = await makeMembership(prisma, p1User.id, k.id, 'PENGURUS');
      const p2User = await makeUser(prisma);
      const p2 = await makeMembership(prisma, p2User.id, k.id, 'PENGURUS');
      const p1Auth = authUser(p1User.id, [{ membershipId: p1.id, komunitasId: k.id, role: 'PENGURUS' }]);

      // Meski sudah ada 2 pengurus aktif, p1 tidak boleh menonaktifkan atau mengeluarkan peran PENGURUS dirinya sendiri
      await assert.rejects(
        (komunitasService.updateMemberStatus as (kId: string, mId: string, dto: unknown, actor?: unknown) => Promise<unknown>)(
          k.id,
          p1.id,
          { status: 'INACTIVE', reason: 'Uji' },
          p1Auth
        ),
        (err: { status?: number }) => err.status === 400
      );
      await assert.rejects(
        (komunitasService.removeMember as (kId: string, mId: string, actor?: unknown) => Promise<unknown>)(k.id, p1.id, p1Auth),
        (err: { status?: number }) => err.status === 400
      );

      // Tetapi p1 boleh menonaktifkan pengurus LAIN (p2) selama masih ada pengurus aktif (p1)
      await (komunitasService.updateMemberStatus as (kId: string, mId: string, dto: unknown, actor?: unknown) => Promise<unknown>)(
        k.id,
        p2.id,
        { status: 'INACTIVE', reason: 'Uji' },
        p1Auth
      );
      const p2Row = await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: p2.id } });
      assert.equal(p2Row.status, 'INACTIVE');
    });
  });

  // ---------------- No. 20: akses baca tabungan dan riwayat poin disamakan untuk Petugas dan Pengurus ----------------
  describe('No. 20: petugas dan pengurus boleh membaca tabungan dan riwayat poin anggota', () => {
    it('pointsWallet_dan_savings_assertAccess_sama_mengizinkan_petugas_dan_pengurus_komunitas_itu', async () => {
      const k = await makeKomunitas(prisma, 0);
      const other = await makeKomunitas(prisma, 0);
      const anggotaUser = await makeUser(prisma);
      const anggota = await makeMembership(prisma, anggotaUser.id, k.id, 'ANGGOTA');
      const peerUser = await makeUser(prisma);
      const peer = await makeMembership(prisma, peerUser.id, k.id, 'ANGGOTA');
      const petugasUser = await makeUser(prisma);
      const petugas = await makeMembership(prisma, petugasUser.id, k.id, 'PETUGAS');
      const pengurusUser = await makeUser(prisma);
      const pengurus = await makeMembership(prisma, pengurusUser.id, k.id, 'PENGURUS');
      const foreignPetugasUser = await makeUser(prisma);
      const foreignPetugas = await makeMembership(prisma, foreignPetugasUser.id, other.id, 'PETUGAS');

      const anggotaAuth = authUser(anggotaUser.id, [{ membershipId: anggota.id, komunitasId: k.id, role: 'ANGGOTA' }]);
      const peerAuth = authUser(peerUser.id, [{ membershipId: peer.id, komunitasId: k.id, role: 'ANGGOTA' }]);
      const petugasAuth = authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: k.id, role: 'PETUGAS' }]);
      const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: k.id, role: 'PENGURUS' }]);
      const foreignAuth = authUser(foreignPetugasUser.id, [{ membershipId: foreignPetugas.id, komunitasId: other.id, role: 'PETUGAS' }]);

      const pointsWallet = new PointsWalletService(prisma);
      const waste = buildWasteService(prisma, { ledgerWrite: false });

      for (const allowed of [anggotaAuth, petugasAuth, pengurusAuth]) {
        await pointsWallet.assertAccess(allowed, anggota.id);
        await waste.savings.assertAccess(allowed, anggota.id);
      }
      for (const denied of [peerAuth, foreignAuth]) {
        await assert.rejects(pointsWallet.assertAccess(denied, anggota.id), (err: { status?: number }) => err.status === 403);
        await assert.rejects(waste.savings.assertAccess(denied, anggota.id), (err: { status?: number }) => err.status === 403);
      }
    });
  });
});
