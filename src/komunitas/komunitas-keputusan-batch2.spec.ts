/**
 * Tes keputusan tim Batch 2 (area komunitas, keluar sendiri, bank sampah, Pasar, katalog otomatis, status, admin wilayah):
 * No. 73, 81, 82, 80, 62/77, 23.
 * Dijalankan ke rumahpilah_test dengan DATABASE_URL eksplisit.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Reflector } from '@nestjs/core';
import { BadRequestException, ForbiddenException, UnauthorizedException, type ExecutionContext } from '@nestjs/common';
import { hashPassword, verifyPassword } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { CashSettlementsController } from '../cash-settlements/cash-settlements.controller';
import { DashboardService } from '../dashboard/dashboard.service';
import { MarketOrdersService } from '../market/market-orders.service';
import { MarketProductsService } from '../market/market-products.service';
import type { MediaService } from '../media/media.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { UsersService } from '../users/users.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { KomunitasService } from './komunitas.service';
import {
  authUser,
  buildWasteService,
  cleanupFixtures,
  createTestPrisma,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';

let prisma: PrismaService;
let komunitasService: KomunitasService;

describe('Keputusan tim Batch 2: komunitas & fitur', () => {
  before(async () => {
    prisma = await createTestPrisma();
    const authStub = {
      assertStillGlobalAdmin: async () => undefined,
      invalidateSessions: async () => undefined
    } as unknown as AuthService;
    komunitasService = new KomunitasService(prisma, authStub, new NotificationsService(prisma), new WasteCatalogService(prisma));
  });

  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  // ---------------- No. 73: anggota bisa keluar sendiri dari komunitas bila saldo tabungan nol ----------------
  describe('No. 73: anggota keluar sendiri dari komunitas', () => {
    it('menolak_keluar_jika_saldo_tidak_nol_dan_berhasil_menonaktifkan_saat_saldo_nol', async () => {
      const k = await makeKomunitas(prisma, 0);
      const anggotaUser = await makeUser(prisma);
      const anggota = await makeMembership(prisma, anggotaUser.id, k.id, 'ANGGOTA');
      const pengurusUser = await makeUser(prisma);
      const pengurus = await makeMembership(prisma, pengurusUser.id, k.id, 'PENGURUS');
      const anggotaAuth = authUser(anggotaUser.id, [{ membershipId: anggota.id, komunitasId: k.id, role: 'ANGGOTA' }]);
      const pengurusAuth = authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: k.id, role: 'PENGURUS' }]);
      const waste = buildWasteService(prisma, { ledgerWrite: true });

      // 1) Staf tidak boleh keluar sendiri lewat jalur anggota
      await assert.rejects(
        (komunitasService as unknown as { leaveKomunitas: (id: string, u: unknown) => Promise<unknown> }).leaveKomunitas(
          k.id,
          pengurusAuth
        ),
        (err: { status?: number }) => err.status === 400
      );

      // 2) Anggota masih punya saldo tabungan > 0 -> ditolak 400
      await prisma.$transaction((tx) =>
        waste.savings.appendEntry(tx, {
          membershipId: anggota.id,
          type: 'SALDO_AWAL',
          amount: 15000,
          performedByUserId: pengurusUser.id
        })
      );
      await assert.rejects(
        (komunitasService as unknown as { leaveKomunitas: (id: string, u: unknown) => Promise<unknown> }).leaveKomunitas(k.id, anggotaAuth),
        (err: { status?: number; message?: string }) => err.status === 400 && /saldo tabungan/i.test(err.message ?? '')
      );

      // 3) Setelah saldo tabungan nol -> berhasil, keanggotaan menjadi INACTIVE (tidak dihapus)
      await waste.savings.withdraw(pengurusAuth, anggota.id, { amount: 15000, requestId: crypto.randomUUID() });
      const res = (await (
        komunitasService as unknown as { leaveKomunitas: (id: string, u: unknown) => Promise<{ left: boolean }> }
      ).leaveKomunitas(k.id, anggotaAuth)) as { left: boolean };
      assert.equal(res.left, true);

      const m = await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: anggota.id } });
      assert.equal(m.status, 'INACTIVE');
    });
  });

  // ---------------- No. 81: petugas boleh melihat riwayat setoran bank sampah, membatalkan hanya pengurus ----------------
  describe('No. 81: akses riwayat dan pembatalan setoran bank sampah', () => {
    it('petugas_boleh_akses_list_tetapi_ditolak_pada_cancel', () => {
      const guard = new KomunitasRoleGuard(new Reflector(), null as never);
      const ctxFor = (handler: unknown, user: unknown, komunitasId: string) =>
        ({
          getHandler: () => handler,
          getClass: () => CashSettlementsController,
          switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId }, body: {} }) })
        }) as unknown as ExecutionContext;

      const petugas = authUser('u-ptg', [{ membershipId: 'm-ptg', komunitasId: 'k1', role: 'PETUGAS' }]);
      const pengurus = authUser('u-pgr', [{ membershipId: 'm-pgr', komunitasId: 'k1', role: 'PENGURUS' }]);
      const anggota = authUser('u-agt', [{ membershipId: 'm-agt', komunitasId: 'k1', role: 'ANGGOTA' }]);

      assert.equal(guard.canActivate(ctxFor(CashSettlementsController.prototype.list, petugas, 'k1')), true);
      assert.equal(guard.canActivate(ctxFor(CashSettlementsController.prototype.list, pengurus, 'k1')), true);
      assert.throws(() => guard.canActivate(ctxFor(CashSettlementsController.prototype.list, anggota, 'k1')), ForbiddenException);

      assert.throws(() => guard.canActivate(ctxFor(CashSettlementsController.prototype.cancel, petugas, 'k1')), ForbiddenException);
      assert.equal(guard.canActivate(ctxFor(CashSettlementsController.prototype.cancel, pengurus, 'k1')), true);
    });
  });

  // ---------------- No. 82: pesanan Pasar milik pengurus sendiri mengikuti peran aktif + isOwnOrder ----------------
  describe('No. 82: pesanan Pasar milik pengurus sendiri mengikuti peran aktif', () => {
    it('getDetail_mengembalikan_viewerRole_BUYER_saat_diminta_dan_menandai_isOwnOrder', async () => {
      const k = await makeKomunitas(prisma, 0);
      const u = await makeUser(prisma);
      const mPengurus = await makeMembership(prisma, u.id, k.id, 'PENGURUS');
      const mAnggota = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
      const dualAuth = authUser(u.id, [
        { membershipId: mPengurus.id, komunitasId: k.id, role: 'PENGURUS' },
        { membershipId: mAnggota.id, komunitasId: k.id, role: 'ANGGOTA' }
      ]);

      const mediaStub = { isOwnMediaUrl: () => true } as unknown as MediaService;
      const products = new MarketProductsService(prisma, mediaStub);
      const orders = new MarketOrdersService(prisma, new NotificationsService(prisma), komunitasService);

      const product = await products.create(dualAuth, k.id, {
        name: 'Pupuk Uji 82',
        category: 'OLAHAN',
        unit: 'kg',
        price: 10000,
        stock: 5,
        status: 'ACTIVE'
      } as never);
      const created = await orders.create(dualAuth, k.id, {
        idempotencyKey: 'key_own_order_82',
        items: [{ productId: product.id, qty: 1 }]
      } as never);

      try {
        const asBuyer = (await (
          orders.getDetail as (
            user: unknown,
            id: string,
            asRole?: 'BUYER' | 'PENGURUS'
          ) => Promise<{ viewerRole: string; isOwnOrder?: boolean }>
        )(dualAuth, created.id, 'BUYER')) as { viewerRole: string; isOwnOrder?: boolean };
        assert.equal(asBuyer.viewerRole, 'BUYER', 'mode Anggota harus melihat tampilan BUYER agar tombol Batalkan tampil');
        assert.equal(asBuyer.isOwnOrder, true, 'isOwnOrder harus true untuk peringatan konflik kepentingan');

        const asPengurus = (await (
          orders.getDetail as (
            user: unknown,
            id: string,
            asRole?: 'BUYER' | 'PENGURUS'
          ) => Promise<{ viewerRole: string; isOwnOrder?: boolean }>
        )(dualAuth, created.id, 'PENGURUS')) as { viewerRole: string; isOwnOrder?: boolean };
        assert.equal(asPengurus.viewerRole, 'PENGURUS');
        assert.equal(asPengurus.isOwnOrder, true);
      } finally {
        await prisma.marketOrder.deleteMany({ where: { komunitasId: k.id } });
        await prisma.marketProduct.deleteMany({ where: { komunitasId: k.id } });
      }
    });
  });

  describe('No. 55: batas bulan ini memakai WIB (UTC+7)', () => {
    it('setoran_tanggal_1_pukul_01_WIB_dihitung_di_bulan_ini_pada_dashboard_dan_ringkasan_komunitas', async () => {
      const k = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'APPROVED' } });
      const petugas = await makeUser(prisma);
      const anggota = await makeUser(prisma);
      const pm = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
      const am = await makeMembership(prisma, anggota.id, k.id, 'ANGGOTA');
      const dashboard = new DashboardService(prisma);

      // Tanggal 1 bulan berjalan pukul 01:00 WIB = hari terakhir bulan lalu pukul 18:00 UTC.
      const nowWib = new Date(Date.now() + 7 * 60 * 60 * 1000);
      const startOfThisMonthWibUtcMs = Date.UTC(nowWib.getUTCFullYear(), nowWib.getUTCMonth(), 1) - 7 * 60 * 60 * 1000;
      const tgl1Pukul01Wib = new Date(startOfThisMonthWibUtcMs + 60 * 60 * 1000);
      const akhirBulanLalu2330Wib = new Date(startOfThisMonthWibUtcMs - 30 * 60 * 1000);

      const beforeKpis = await dashboard.getKpis();

      // Buat setoran pukul 01:00 WIB tgl 1 (HARUS masuk bulan ini) dan 23:30 WIB akhir bulan lalu (TIDAK masuk bulan ini).
      const txBulanIni = await prisma.wasteTransaction.create({
        data: {
          komunitasId: k.id,
          petugasMembershipId: pm.id,
          anggotaMembershipId: am.id,
          wasteType: 'PLASTIK',
          totalWeightKg: 4.5,
          totalValue: 0,
          status: 'VERIFIED',
          weighedAt: tgl1Pukul01Wib,
          lines: {
            create: { material: 'Botol PET', wasteType: 'PLASTIK', direction: 'OUTPUT', uom: 'KG', qty: 4.5, unitPrice: 0, subtotal: 0 }
          }
        }
      });
      const txBulanLalu = await prisma.wasteTransaction.create({
        data: {
          komunitasId: k.id,
          petugasMembershipId: pm.id,
          anggotaMembershipId: am.id,
          wasteType: 'PLASTIK',
          totalWeightKg: 9.0,
          totalValue: 0,
          status: 'VERIFIED',
          weighedAt: akhirBulanLalu2330Wib,
          lines: {
            create: { material: 'Botol PET', wasteType: 'PLASTIK', direction: 'OUTPUT', uom: 'KG', qty: 9.0, unitPrice: 0, subtotal: 0 }
          }
        }
      });

      try {
        const afterKpis = await dashboard.getKpis();
        assert.equal(
          afterKpis.totalTransactionsThisMonth - beforeKpis.totalTransactionsThisMonth,
          1,
          'setoran 01:00 WIB tgl 1 harus terhitung di bulan ini, sedangkan 23:30 WIB akhir bulan lalu tidak'
        );
        assert.equal(
          Math.round((afterKpis.totalWasteWeightKgThisMonth.value - beforeKpis.totalWasteWeightKgThisMonth.value) * 100) / 100,
          4.5,
          'berat setoran 01:00 WIB tgl 1 harus masuk bucket bulan ini WIB'
        );

        const summary = await komunitasService.monthlySummary(k.id);
        assert.equal(summary.transactionCount, 1);
        assert.equal(summary.totalWeightKg, 4.5);
      } finally {
        await prisma.wasteTransactionLine.deleteMany({ where: { transactionId: { in: [txBulanIni.id, txBulanLalu.id] } } });
        await prisma.wasteTransaction.deleteMany({ where: { id: { in: [txBulanIni.id, txBulanLalu.id] } } });
      }
    });
  });

  describe('No. 80: salin daftar harga acuan otomatis saat komunitas disetujui', () => {
    it('verify_APPROVED_menyalin_katalog_acuan_jika_komunitas_belum_punya_item', async () => {
      const admin = await makeUser(prisma);
      await prisma.globalRoleAssignment.create({ data: { userId: admin.id, role: 'SUPER_ADMIN' } });
      const adminAuth = authUser(admin.id, [], 'SUPER_ADMIN');
      const k = await makeKomunitas(prisma);
      await prisma.komunitas.update({
        where: { id: k.id },
        data: { verificationStatus: 'PENDING', facilities: ['PLASTIK'] }
      });

      const refSku = `REF-80-${Date.now()}`;
      const refItem = await prisma.wasteCatalogItem.create({
        data: {
          komunitasId: null,
          sku: refSku,
          name: 'Botol Uji Acuan No 80',
          category: 'PLASTIK',
          uom: 'KG',
          currentPrice: 3500,
          status: 'ACTIVE'
        }
      });

      try {
        assert.equal(await prisma.wasteCatalogItem.count({ where: { komunitasId: k.id } }), 0, 'awal kosong');
        await komunitasService.verify(k.id, { status: 'APPROVED' }, adminAuth);
        const copied = await prisma.wasteCatalogItem.findFirst({ where: { komunitasId: k.id, sku: refSku } });
        assert.ok(copied, 'item katalog acuan harus tersalin otomatis saat komunitas disetujui');
        assert.equal(Number(copied.currentPrice), 3500);
      } finally {
        await prisma.wasteCatalogItem.deleteMany({ where: { komunitasId: k.id } });
        await prisma.wasteCatalogItem.delete({ where: { id: refItem.id } });
      }
    });
  });

  describe('No. 87: admin bisa mengganti nama sendiri dan kata sandi sendiri', () => {
    it('updateProfile_mengubah_nama_dan_changePassword_memverifikasi_sandi_lama_serta_mencabut_sesi', async () => {
      const user = await makeUser(prisma);
      await prisma.user.update({ where: { id: user.id }, data: { passwordHash: hashPassword('SandiLama123') } });
      const auth = new AuthService(prisma, {} as never, { get: () => undefined } as never, {} as never, {} as never);

      const updated = await auth.updateProfile(user.id, { name: 'Admin Nama Baru' } as never);
      assert.equal(updated.name, 'Admin Nama Baru', 'nama profil harus berubah lewat PATCH /auth/me');

      const changePassword = (
        auth as unknown as { changePassword?: (id: string, dto: { currentPassword: string; newPassword: string }) => Promise<unknown> }
      ).changePassword;
      assert.equal(typeof changePassword, 'function', 'AuthService.changePassword harus tersedia');

      await assert.rejects(
        () => changePassword!.call(auth, user.id, { currentPassword: 'SalahPassword', newPassword: 'SandiBaru123' }),
        UnauthorizedException,
        'sandi saat ini salah harus ditolak 401'
      );

      const beforeVer = (await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { tokenVersion: true } })).tokenVersion;
      await changePassword!.call(auth, user.id, { currentPassword: 'SandiLama123', newPassword: 'SandiBaru123' });
      const afterRow = await prisma.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { passwordHash: true, tokenVersion: true }
      });
      assert.ok(verifyPassword('SandiBaru123', afterRow.passwordHash), 'kata sandi baru harus tersimpan');
      assert.equal(afterRow.tokenVersion, beforeVer + 1, 'tokenVersion harus naik agar sesi lama dicabut');
    });
  });

  describe('No. 62, 77: alur status komunitas dan Perbaiki & ajukan ulang', () => {
    it('APPROVED_tidak_bisa_kembali_ke_PENDING_atau_REJECTED_dan_REJECTED_bisa_diajukan_ulang_dengan_akun_sama', async () => {
      const admin = await makeUser(prisma);
      await prisma.globalRoleAssignment.create({ data: { userId: admin.id, role: 'SUPER_ADMIN' } });
      const adminAuth = authUser(admin.id, [], 'SUPER_ADMIN');

      // 1. Komunitas APPROVED ditolak bila dicoba dikembalikan ke PENDING atau REJECTED.
      const kApproved = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: kApproved.id }, data: { verificationStatus: 'APPROVED' } });
      await assert.rejects(
        () => komunitasService.verify(kApproved.id, { status: 'PENDING' }, adminAuth),
        BadRequestException,
        'APPROVED -> PENDING harus ditolak 400'
      );
      await assert.rejects(
        () => komunitasService.verify(kApproved.id, { status: 'REJECTED', note: 'coba tolak' }, adminAuth),
        BadRequestException,
        'APPROVED -> REJECTED harus ditolak 400'
      );

      // 2. Komunitas REJECTED dapat dilihat preview-nya dan diajukan ulang dengan akun pengurus yang sama.
      const kRejected = await makeKomunitas(prisma);
      await prisma.komunitas.update({
        where: { id: kRejected.id },
        data: { verificationStatus: 'REJECTED', documents: { note: 'Alamat kurang lengkap' } }
      });
      const pengurus = await makeUser(prisma);
      await prisma.user.update({
        where: { id: pengurus.id },
        data: { passwordHash: hashPassword('SandiPengurus123'), phone: '081234560077' }
      });
      await makeMembership(prisma, pengurus.id, kRejected.id, 'PENGURUS');

      const svc = komunitasService as unknown as {
        resubmitPreview?: (dto: { email: string; password: string }) => Promise<{ rejectionReason: string | null; komunitasId: string }>;
        resubmit?: (dto: Record<string, unknown>) => Promise<{ verificationStatus: string; name: string }>;
      };
      assert.equal(typeof svc.resubmitPreview, 'function', 'resubmitPreview harus tersedia');
      assert.equal(typeof svc.resubmit, 'function', 'resubmit harus tersedia');

      await assert.rejects(
        () => svc.resubmitPreview!({ email: pengurus.email, password: 'Salah' }),
        UnauthorizedException,
        'sandi salah harus ditolak 401'
      );

      const preview = await svc.resubmitPreview!({ email: pengurus.email, password: 'SandiPengurus123' });
      assert.equal(preview.komunitasId, kRejected.id);
      assert.equal(preview.rejectionReason, 'Alamat kurang lengkap');

      const resubmitted = await svc.resubmit!({
        email: pengurus.email,
        password: 'SandiPengurus123',
        komunitasName: 'Komunitas Perbaikan No 77',
        kecamatan: 'Antapani',
        kelurahan: 'Antapani Kidul',
        address: 'Jl. Perbaikan No. 77 RT 01/02',
        facilities: ['PLASTIK', 'KERTAS'],
        contactName: 'Pengurus Perbaikan',
        contactPhone: '081234560077'
      });
      assert.equal(resubmitted.verificationStatus, 'PENDING');
      assert.equal(resubmitted.name, 'Komunitas Perbaikan No 77');
      const row = await prisma.komunitas.findUniqueOrThrow({ where: { id: kRejected.id } });
      assert.equal(row.verificationStatus, 'PENDING');
      assert.equal(row.name, 'Komunitas Perbaikan No 77');
    });
  });

  describe('No. 23: batas wewenang Admin Wilayah (regionScope & tanpa aksi platform) + AuditLog peran admin', () => {
    it('admin_wilayah_ditolak_pada_aksi_platform_dan_di_luar_wilayahnya_serta_perubahan_peran_tercatat', async () => {
      const superAdmin = await makeUser(prisma);
      await prisma.globalRoleAssignment.create({ data: { userId: superAdmin.id, role: 'SUPER_ADMIN' } });
      const regional = await makeUser(prisma);
      await prisma.globalRoleAssignment.create({
        data: { userId: regional.id, role: 'REGIONAL_ADMIN', regionScope: 'Antapani' }
      });
      const regionalAuth = authUser(regional.id, [], 'REGIONAL_ADMIN');

      // 1. Ditolak 403 ubah aturan poin platform.
      const pointRules = new PointRulesService(prisma);
      await assert.rejects(
        () => pointRules.update({ pointsPerKg: 10, keaktifanPoints: 5, eventPoints: 20 }, regional.id),
        ForbiddenException,
        'Admin Wilayah tidak boleh mengubah aturan poin platform'
      );

      // 2. Ditolak 403 mengelola katalog acuan platform (komunitasId = null).
      const catalog = new WasteCatalogService(prisma);
      await assert.rejects(
        () =>
          catalog.create(
            {
              sku: `REG23-${Date.now()}`,
              name: 'Uji Acuan 23',
              category: 'PLASTIK',
              uom: 'KG',
              currentPrice: 1000
            } as never,
            regionalAuth
          ),
        ForbiddenException,
        'Admin Wilayah tidak boleh menambah katalog acuan platform'
      );

      // 3. Ditolak 403 softDelete komunitas (walau di wilayahnya sendiri).
      const kInScope = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: kInScope.id }, data: { kecamatan: 'Antapani', verificationStatus: 'PENDING' } });
      await assert.rejects(
        () => komunitasService.softDelete(kInScope.id, { reason: 'coba hapus' }, regionalAuth),
        ForbiddenException,
        'Admin Wilayah tidak boleh menonaktifkan komunitas'
      );

      // 4. Ditolak 403 memverifikasi komunitas di luar regionScope, tetapi boleh di dalam regionScope.
      const kOutScope = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: kOutScope.id }, data: { kecamatan: 'Coblong', verificationStatus: 'PENDING' } });
      await assert.rejects(
        () => komunitasService.verify(kOutScope.id, { status: 'APPROVED' }, regionalAuth),
        ForbiddenException,
        'Admin Wilayah tidak boleh memverifikasi komunitas di luar regionScope'
      );
      const verifiedInScope = await komunitasService.verify(kInScope.id, { status: 'APPROVED' }, regionalAuth);
      assert.equal(verifiedInScope.verificationStatus, 'APPROVED', 'Admin Wilayah boleh memverifikasi komunitas di wilayahnya');

      // 5. C03: assignGlobalRole & revokeGlobalRole oleh Super Admin menulis AuditLog.
      const candidate = await makeUser(prisma);
      const authStub = {
        assertStillGlobalAdmin: async () => undefined,
        invalidateSessions: async () => undefined
      } as unknown as AuthService;
      const users = new UsersService(prisma, authStub);
      await users.assignGlobalRole(candidate.id, 'REGIONAL_ADMIN', superAdmin.id, 'Antapani');
      await users.revokeGlobalRole(candidate.id, 'REGIONAL_ADMIN', superAdmin.id);

      const logs = await prisma.auditLog.findMany({
        where: { entityType: 'User', entityId: candidate.id, action: { in: ['ADMIN_GLOBAL_ROLE_ASSIGNED', 'ADMIN_GLOBAL_ROLE_REVOKED'] } }
      });
      assert.equal(logs.length, 2, 'beri dan cabut peran admin harus dicatat di AuditLog');
    });
  });
});
