/**
 * Tes keputusan tim Bagian C (C1, C2, C3 + migrasi additive):
 * No. 35, 34, 33/58, 13, 101, 16, 1, 30, 8+9, 60/67, 76, 53.
 * Dijalankan ke rumahpilah_test dengan DATABASE_URL eksplisit.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JwtService } from '@nestjs/jwt';
import { hashPassword } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';
import { AuthService } from '../auth/auth.service';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { CommunityFeedService } from '../community-feed/community-feed.service';
import { ExchangeRatesService } from '../exchange-rates/exchange-rates.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { ModerationService } from '../moderation/moderation.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import { RewardsService } from '../rewards/rewards.service';
import { SavingsService } from '../savings/savings.service';
import { UsersService } from '../users/users.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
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

describe('Keputusan tim Bagian C', () => {
  before(async () => {
    prisma = await createTestPrisma();
  });

  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  describe('No. 35: tanda diedit (editedAt) pada postingan feed', () => {
    it('editedAt_tetap_null_saat_disukai_dan_terisi_saat_isi_diubah', async () => {
      const k = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'APPROVED' } });
      const u = await makeUser(prisma);
      const m = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
      const actor = authUser(u.id, [{ membershipId: m.id, komunitasId: k.id, role: 'ANGGOTA' }]);
      const feed = new CommunityFeedService(prisma);

      const post = await feed.createPost(actor, { komunitasId: k.id, content: 'Isi awal' });
      try {
        assert.equal(post.editedAt, null, 'post baru belum diedit');

        await feed.toggleLike(post.id, actor);
        const afterLike = await feed.getPostDetail(post.id, actor);
        assert.equal(afterLike.editedAt, null, 'like tidak boleh mengisi editedAt');

        await feed.updatePost(post.id, actor, { content: 'Isi sesudah diedit' });
        const afterEditDetail = await feed.getPostDetail(post.id, actor);
        assert.ok(afterEditDetail.editedAt instanceof Date, 'detail post harus membawa editedAt setelah diedit');

        const list = (await feed.listPosts(k.id, 1, 20, actor)) as { items: { id: string; editedAt: Date | null }[] };
        const found = list.items.find((p) => p.id === post.id);
        assert.ok(found?.editedAt instanceof Date, 'daftar post harus membawa editedAt setelah diedit');
      } finally {
        await prisma.communityPost.delete({ where: { id: post.id } });
      }
    });
  });

  describe('No. 34: alasan penolakan permintaan bergabung komunitas', () => {
    it('alasan_tolak_tersimpan_terlihat_oleh_pemohon_dan_hilang_saat_ajukan_ulang', async () => {
      const k = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'APPROVED' } });
      const pengurus = await makeUser(prisma);
      await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const warga = await makeUser(prisma);
      const sentNotifs: { userId: string; title: string; body: string }[] = [];
      const notifStub = {
        notify: async (userId: string, _type: string, title: string, body: string) => {
          sentNotifs.push({ userId, title, body });
        }
      };
      const svc = new KomunitasService(prisma, null as never, notifStub as never, null as never);

      const req = await svc.requestJoin(k.id, warga.id);
      try {
        const rejected = await svc.resolveJoinRequest(
          k.id,
          req.id,
          { status: 'REJECTED', reason: 'Di luar wilayah RT/RW komunitas' },
          pengurus.id
        );
        assert.equal(rejected.status, 'REJECTED');
        assert.equal(rejected.rejectionReason, 'Di luar wilayah RT/RW komunitas');
        assert.ok(
          sentNotifs.some((n) => n.userId === warga.id && n.body.includes('Di luar wilayah RT/RW komunitas')),
          'notifikasi penolakan harus memuat alasan dari pengurus'
        );

        const mine = await svc.listMyJoinRequests(warga.id);
        const mineEntry = mine.find((r) => r.id === req.id);
        assert.equal(mineEntry?.rejectionReason, 'Di luar wilayah RT/RW komunitas');

        const pengurusList = await svc.listJoinRequests(k.id, 'REJECTED');
        const pEntry = pengurusList.find((r) => r.id === req.id);
        assert.equal(pEntry?.rejectionReason, 'Di luar wilayah RT/RW komunitas');

        const resubmitted = await svc.requestJoin(k.id, warga.id);
        assert.equal(resubmitted.status, 'PENDING');
        assert.equal(resubmitted.rejectionReason, null, 'alasan lama harus dibersihkan saat mengajukan ulang');
      } finally {
        await prisma.komunitasJoinRequest.deleteMany({ where: { id: req.id } });
      }
    });
  });

  describe('No. 101: barang tanpa harga tercatat null (belum bisa dinilai), bukan Rp 0', () => {
    it('riwayat_harga_awal_null_dan_setoran_tanpa_harga_ditandai_hasUnpricedLines_rupiahValue_null', async () => {
      const k = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: k.id }, data: { rewardDisplay: 'BOTH' } });
      const pengurus = await makeUser(prisma);
      const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const petugas = await makeUser(prisma);
      const pt = await makeMembership(prisma, petugas.id, k.id, 'PETUGAS');
      const warga = await makeUser(prisma);
      const am = await makeMembership(prisma, warga.id, k.id, 'ANGGOTA');
      const pengurusAuth = authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
      const petugasAuth = authUser(petugas.id, [{ membershipId: pt.id, komunitasId: k.id, role: 'PETUGAS' }]);

      // 1. Item baru tanpa harga (currentPrice = null), lalu diberi harga pertama kali -> history.price harus null bukan 0.
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: null });
      const beforePriceSet = new Date(Date.now() + 50);
      await new Promise((r) => setTimeout(r, 120));
      const catalogSvc = new WasteCatalogService(prisma, null as never);
      await catalogSvc.updatePrice(item.id, { price: 2500 }, pengurusAuth);

      const history = await prisma.wasteCatalogPriceHistory.findMany({ where: { itemId: item.id } });
      assert.equal(history.length, 1);
      assert.equal(history[0].price, null, 'harga lama yang kosong harus disimpan sebagai null, bukan 0');

      const priceBefore = await catalogSvc.priceAtDetailed([item.id], beforePriceSet, k.id);
      assert.equal(priceBefore.get(item.id)?.price, null);
      assert.equal(priceBefore.get(item.id)?.reason, 'HARGA_KOSONG');

      // 2. Transaksi untuk barang tanpa harga -> hasUnpricedLines = true, rupiahValue = null (bukan 0).
      const unpricedItem = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: null });
      const waste = buildWasteService(prisma);
      const tx = await waste.service.create(
        {
          komunitasId: k.id,
          anggotaMembershipId: am.id,
          totalWeightKg: 2,
          lines: [{ catalogItemId: unpricedItem.id, material: unpricedItem.name, wasteType: 'PLASTIK', qty: 2, uom: 'KG', unitPrice: 0 }]
        } as never,
        petugasAuth
      );
      trackDeposit(tx.id);
      await waste.settle();
      const verified = await waste.service.findOne(tx.id, pengurusAuth);
      assert.equal(verified.status, 'VERIFIED');
      assert.equal(verified.hasUnpricedLines, true);
      assert.equal(verified.rupiahValue, null, 'setoran tanpa harga tidak boleh bernilai Rp 0');
    });
  });

  describe('No. 16: penambahan akun terdaftar lewat undangan yang harus diterima', () => {
    it('undang_akun_terdaftar_tidak_langsung_jadi_anggota_dan_harus_diterima_pemilik', async () => {
      const k = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'APPROVED' } });
      const pengurus = await makeUser(prisma);
      await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const target = await makeUser(prisma);
      await prisma.user.update({ where: { id: target.id }, data: { name: 'Nama Rahasia Target' } });
      const stranger = await makeUser(prisma);

      const notifStub = { notify: async () => undefined };
      const svc = new KomunitasService(prisma, null as never, notifStub as never, null as never);

      const res = await svc.addMember(k.id, { email: target.email, name: 'Nama Tebakan', role: 'ANGGOTA' }, pengurus.id);
      assert.equal(res.invited, true, 'akun terdaftar harus menerima undangan, bukan langsung ditambahkan');
      assert.ok(!JSON.stringify(res).includes('Nama Rahasia Target'), 'respons undangan tidak boleh membocorkan nama akun');
      const invId = (res as { invitation: { id: string } }).invitation.id;
      try {
        const beforeAccept = await prisma.komunitasMembership.findMany({ where: { userId: target.id, komunitasId: k.id } });
        assert.equal(beforeAccept.length, 0, 'belum boleh jadi anggota sebelum menerima undangan');

        const strangerAuth = authUser(stranger.id, []);
        await assert.rejects(
          svc.respondInvitation(invId, { action: 'ACCEPT' }, strangerAuth),
          (err: { status?: number }) => err.status === 403
        );

        const targetAuth = { ...authUser(target.id, []), email: target.email, name: target.name };
        const mine = await svc.listMyInvitations(targetAuth);
        assert.ok(mine.some((i) => i.id === invId));

        await svc.respondInvitation(invId, { action: 'ACCEPT' }, targetAuth);
        const afterAccept = await prisma.komunitasMembership.findMany({
          where: { userId: target.id, komunitasId: k.id, status: 'ACTIVE' }
        });
        assert.equal(afterAccept.length, 1, 'setelah menerima undangan harus menjadi anggota aktif');
      } finally {
        await prisma.komunitasInvitation.deleteMany({ where: { komunitasId: k.id } });
      }
    });
  });

  describe('No. 1: pengajuan pencairan tabungan oleh warga dan persetujuan staf', () => {
    it('warga_ajukan_pencairan_staf_setujui_menulis_PENARIKAN_dan_cegah_persetujuan_ganda', async () => {
      const k = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: k.id }, data: { withdrawMinDeposits: 0, rewardDisplay: 'BOTH' } });
      const warga = await makeUser(prisma);
      const am = await makeMembership(prisma, warga.id, k.id, 'ANGGOTA');
      const pengurus = await makeUser(prisma);
      const pm = await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const wargaAuth = { ...authUser(warga.id, [{ membershipId: am.id, komunitasId: k.id, role: 'ANGGOTA' }]), name: warga.name };
      const pengurusAuth = {
        ...authUser(pengurus.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]),
        name: pengurus.name
      };

      const cfg = { get: (key: string) => (key === 'SAVINGS_LEDGER_WRITE' ? 'true' : undefined) };
      const savings = new SavingsService(prisma, cfg, { notify: async () => undefined as never });

      await prisma.$transaction((tx) =>
        savings.appendEntry(tx, { membershipId: am.id, type: 'SALDO_AWAL', amount: 50000, note: 'Saldo uji' })
      );

      try {
        // Ajukan Rp 30.000 -> sukses.
        const req1 = await savings.createWithdrawalRequest(wargaAuth, am.id, { amount: 30000, note: 'Ambil tunai Minggu' });
        assert.equal(req1.status, 'PENDING');
        assert.equal(req1.amount, 30000);

        // Ajukan lagi Rp 25.000 -> ditolak 400 karena sisa tersedia hanya Rp 20.000.
        await assert.rejects(
          savings.createWithdrawalRequest(wargaAuth, am.id, { amount: 25000 }),
          (err: { status?: number }) => err.status === 400
        );

        // Terlihat di antrean staf komunitas.
        const queue = await savings.listKomunitasWithdrawalRequests(pengurusAuth, k.id, 'PENDING');
        assert.ok(queue.some((q) => q.id === req1.id));

        // Persetujuan ganda/bersamaan -> hanya satu berhasil, satu ditolak 409, saldo berkurang tepat Rp 30.000.
        const results = await Promise.allSettled([
          savings.resolveWithdrawalRequest(pengurusAuth, req1.id, { status: 'APPROVED' }),
          savings.resolveWithdrawalRequest(pengurusAuth, req1.id, { status: 'APPROVED' })
        ]);
        assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
        const rej = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
        assert.equal((rej.reason as { status?: number }).status, 409);

        const bal = await savings.getBalance(am.id);
        assert.equal(bal.balance, 20000, 'saldo setelah persetujuan harus berkurang tepat 30.000');
        const ledger = await savings.getLedger(am.id, 1, 10);
        assert.ok(ledger.items.some((e) => e.type === 'PENARIKAN' && e.amount === -30000));

        // Ajukan Rp 10.000 lalu ditolak staf -> alasan tersimpan, saldo tetap Rp 20.000.
        const req2 = await savings.createWithdrawalRequest(wargaAuth, am.id, { amount: 10000 });
        await savings.resolveWithdrawalRequest(pengurusAuth, req2.id, { status: 'REJECTED', reason: 'Kas belum tersedia' });
        const mine = await savings.listMemberWithdrawalRequests(am.id);
        const r2 = mine.find((r) => r.id === req2.id);
        assert.equal(r2?.status, 'REJECTED');
        assert.equal(r2?.rejectionReason, 'Kas belum tersedia');
        assert.equal((await savings.getBalance(am.id)).balance, 20000);
      } finally {
        await prisma.savingsWithdrawalRequest.deleteMany({ where: { komunitasId: k.id } });
        await prisma.savingsLedgerEntry.deleteMany({ where: { membershipId: am.id } });
      }
    });
  });

  describe('No. 30: sesi per perangkat (keluar satu perangkat vs semua perangkat)', () => {
    it('keluar_satu_perangkat_tidak_mematikan_perangkat_lain_dan_reuse_terdeteksi', async () => {
      const u = await makeUser(prisma);
      await prisma.user.update({ where: { id: u.id }, data: { passwordHash: hashPassword('SandiUji123!') } });
      const cfg = {
        get: (k: string) =>
          ({
            JWT_ACCESS_SECRET: 'access-secret-uji-30',
            JWT_REFRESH_SECRET: 'refresh-secret-uji-30',
            JWT_ACCESS_TTL: '15m',
            JWT_REFRESH_TTL: '7d'
          })[k]
      };
      const jwt = new JwtService();
      const auth = new AuthService(prisma, jwt, cfg as never, { isConfigured: false } as never, null as never);
      const strategy = new JwtStrategy(cfg as never, prisma);

      try {
        const dev1 = (await auth.login(u.email, 'SandiUji123!')) as { accessToken: string; refreshToken: string };
        const dev2 = (await auth.login(u.email, 'SandiUji123!')) as { accessToken: string; refreshToken: string };

        const sid1 = auth.extractSessionIdFromBearer(`Bearer ${dev1.accessToken}`);
        const sid2 = auth.extractSessionIdFromBearer(`Bearer ${dev2.accessToken}`);
        assert.ok(sid1 && sid2 && sid1 !== sid2, 'dua perangkat harus punya session id berbeda');

        // Keluar hanya di perangkat 1.
        await auth.logout(u.id, { scope: 'device', sessionId: sid1 });

        // Perangkat 1: refresh & JwtStrategy ditolak 401.
        await assert.rejects(auth.refresh(dev1.refreshToken), (err: { status?: number }) => err.status === 401);
        const p1 = jwt.verify<{ sub: string; tokenVersion: number; sid?: string; user: never }>(dev1.accessToken, {
          secret: 'access-secret-uji-30'
        });
        await assert.rejects(strategy.validate(p1), (err: { status?: number }) => err.status === 401);

        // Perangkat 2: tetap hidup dan bisa refresh (rotasi sesi).
        const dev2Rotated = await auth.refresh(dev2.refreshToken);
        const p2 = jwt.verify<{ sub: string; tokenVersion: number; sid?: string; user: never }>(dev2Rotated.accessToken, {
          secret: 'access-secret-uji-30'
        });
        const validated = await strategy.validate(p2);
        assert.equal(validated.id, u.id);

        // Pemakaian ulang refresh token lama perangkat 2 harus ditolak dan mencabut keluarga sesi perangkat 2.
        await assert.rejects(auth.refresh(dev2.refreshToken), (err: { status?: number }) => err.status === 401);
        await assert.rejects(auth.refresh(dev2Rotated.refreshToken), (err: { status?: number }) => err.status === 401);

        // Login perangkat 3 lalu keluar semua perangkat -> ditolak 401.
        const dev3 = (await auth.login(u.email, 'SandiUji123!')) as { accessToken: string; refreshToken: string };
        await auth.logout(u.id, { scope: 'all' });
        await assert.rejects(auth.refresh(dev3.refreshToken), (err: { status?: number }) => err.status === 401);
      } finally {
        await prisma.userSession.deleteMany({ where: { userId: u.id } });
      }
    });
  });

  describe('No. 8 & 9: mode imbalan menentukan fitur dan konversi saldo RUPIAH -> POINTS', () => {
    it('mode_menentukan_fitur_dan_ganti_mode_ke_POINTS_mengonversi_saldo_dengan_kurs_komunitas', async () => {
      const k = await makeKomunitas(prisma, 0, 'RUPIAH');
      const pengurus = await makeUser(prisma);
      await makeMembership(prisma, pengurus.id, k.id, 'PENGURUS');
      const warga = await makeUser(prisma);
      const am = await makeMembership(prisma, warga.id, k.id, 'ANGGOTA');
      const wargaAuth = authUser(warga.id, [{ membershipId: am.id, komunitasId: k.id, role: 'ANGGOTA' }]);

      const cfgOn = { get: (key: string) => (key === 'SAVINGS_LEDGER_WRITE' ? 'true' : undefined) };
      const cfgOff = { get: () => undefined };
      const savingsOn = new SavingsService(prisma, cfgOn, { notify: async () => undefined as never });
      const savingsOff = new SavingsService(prisma, cfgOff, { notify: async () => undefined as never });
      const points = new PointsWalletService(prisma);
      const rewards = new RewardsService(prisma, points, { notify: async () => undefined as never } as never);
      const rates = new ExchangeRatesService(prisma);
      const komSvcOff = new KomunitasService(
        prisma,
        null as never,
        { notify: async () => undefined as never } as never,
        null as never,
        savingsOff,
        points
      );
      const komSvcOn = new KomunitasService(
        prisma,
        null as never,
        { notify: async () => undefined as never } as never,
        null as never,
        savingsOn,
        points
      );

      // Buat hadiah uji sementara.
      const reward = await prisma.rewardCatalogItem.create({
        data: { name: 'Hadiah Uji No9', category: 'VOUCHER', costPoints: 10, stock: 5, isActive: true }
      });

      try {
        // No. 9: mode RUPIAH menolak penukaran poin.
        await points.awardPoints(am.id, 100, 'Poin awal uji');
        await assert.rejects(
          rewards.redeem(reward.id, am.id, wargaAuth),
          (err: { status?: number; message?: string }) => err.status === 400 && /Rupiah saja/i.test(err.message ?? '')
        );

        // Isi saldo tabungan warga Rp 25.000.
        await prisma.$transaction((tx) =>
          savingsOn.appendEntry(tx, { membershipId: am.id, type: 'SALDO_AWAL', amount: 25000, note: 'Saldo uji No8' })
        );

        // No. 8: ganti ke POINTS tanpa kurs ditolak 400.
        await assert.rejects(
          komSvcOn.update(k.id, { rewardDisplay: 'POINTS', confirmConvertSavings: true }, pengurus.id),
          (err: { status?: number; message?: string }) => err.status === 400 && /kurs/i.test(err.message ?? '')
        );

        // Atur kurs komunitas Rp 100 per 1 poin -> Rp 25.000 = 250 poin.
        await rates.set(k.id, '2026-01', 100, pengurus.id);

        // Flag SAVINGS_LEDGER_WRITE mati: pratinjau memberi tahu tidak bisa konversi; update ditolak 400 tanpa menulis ledger/mengubah mode.
        const previewOff = await komSvcOff.previewRewardConversion(k.id);
        assert.equal((previewOff as { ledgerWriteEnabled?: boolean }).ledgerWriteEnabled, false);
        assert.ok((previewOff as { blockedReason?: string | null }).blockedReason, 'pratinjau wajib menyebut alasan blokir saat flag mati');
        await assert.rejects(
          komSvcOff.update(k.id, { rewardDisplay: 'POINTS', confirmConvertSavings: true }, pengurus.id),
          (err: { status?: number; message?: string }) => err.status === 400 && /buku tabungan/i.test(err.message ?? '')
        );
        const stillRupiah = await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } });
        assert.equal(stillRupiah.rewardDisplay, 'RUPIAH', 'mode tidak boleh berubah saat flag mati');
        assert.equal(await prisma.savingsLedgerEntry.count({ where: { membershipId: am.id, type: 'KOREKSI' } }), 0);
        assert.equal(await prisma.pointsLedgerEntry.count({ where: { membershipId: am.id, type: 'ADJUST' } }), 0);

        // Flag SAVINGS_LEDGER_WRITE hidup: pratinjau valid.
        const preview = await komSvcOn.previewRewardConversion(k.id);
        assert.equal((preview as { ledgerWriteEnabled?: boolean }).ledgerWriteEnabled, true);
        assert.equal(preview.affectedMemberCount, 1);
        assert.equal(preview.totalRupiah, 25000);
        assert.equal(preview.totalPoints, 250);

        // Tanpa confirmConvertSavings -> ditolak 400.
        await assert.rejects(
          komSvcOn.update(k.id, { rewardDisplay: 'POINTS' }, pengurus.id),
          (err: { status?: number }) => err.status === 400
        );

        // Dua permintaan konversi bersamaan -> tidak menggandakan KOREKSI maupun ADJUST.
        const concurrent = await Promise.allSettled([
          komSvcOn.update(k.id, { rewardDisplay: 'POINTS', confirmConvertSavings: true }, pengurus.id),
          komSvcOn.update(k.id, { rewardDisplay: 'POINTS', confirmConvertSavings: true }, pengurus.id)
        ]);
        assert.ok(
          concurrent.some((r) => r.status === 'fulfilled'),
          'minimal satu permintaan konversi harus berhasil'
        );

        const afterKom = await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } });
        assert.equal(afterKom.rewardDisplay, 'POINTS');

        const savingsAfter = await savingsOn.getBalance(am.id);
        assert.equal(savingsAfter.balance, 0, 'saldo tabungan harus 0 sesudah konversi');
        const koreksiCount = await prisma.savingsLedgerEntry.count({ where: { membershipId: am.id, type: 'KOREKSI' } });
        assert.equal(koreksiCount, 1, 'baris KOREKSI tidak boleh ganda saat dua permintaan bersamaan');

        const pointsAfter = await points.getBalance(am.id);
        assert.equal(pointsAfter.balance, 350, 'poin harus bertambah tepat 250 dari 100 menjadi 350 (tidak ganda)');
        const adjustCount = await prisma.pointsLedgerEntry.count({ where: { membershipId: am.id, type: 'ADJUST' } });
        assert.equal(adjustCount, 1, 'baris ADJUST tidak boleh ganda saat dua permintaan bersamaan');

        const auditCount = await prisma.auditLog.count({
          where: { entityId: k.id, action: 'KOMUNITAS_SAVINGS_CONVERTED_TO_POINTS' }
        });
        assert.equal(auditCount, 1, 'AuditLog konversi saldo ke poin wajib tercatat tepat sekali');

        // No. 9: setelah mode menjadi POINTS, pengajuan pencairan tabungan ditolak 400.
        await assert.rejects(
          savingsOn.createWithdrawalRequest(wargaAuth, am.id, { amount: 1000 }),
          (err: { status?: number; message?: string }) => err.status === 400 && /Poin saja/i.test(err.message ?? '')
        );
      } finally {
        await prisma.auditLog.deleteMany({ where: { entityId: k.id } });
        await prisma.exchangeRate.deleteMany({ where: { komunitasId: k.id } });
        await prisma.pointsLedgerEntry.deleteMany({ where: { membershipId: am.id } });
        await prisma.savingsLedgerEntry.deleteMany({ where: { membershipId: am.id } });
        await prisma.rewardCatalogItem.deleteMany({ where: { id: reward.id } });
      }
    });
  });

  describe('No. 76: alasan baku moderator terlihat oleh yang bersangkutan', () => {
    it('alasan_baku_moderator_masuk_notifikasi_penulis_post_dan_komentar_dan_teks_bebas_tidak_bocor', async () => {
      const mod = await makeUser(prisma);
      const author = await makeUser(prisma);
      const sent: { userId: string; title: string; body: string }[] = [];
      const notifStub = {
        notify: async (userId: string, _type: string, title: string, body: string) => {
          sent.push({ userId, title, body });
          return undefined as never;
        }
      };
      const modSvc = new ModerationService(prisma, notifStub as never);

      const post1 = await prisma.communityPost.create({ data: { authorId: author.id, content: 'Promo spam uji', mediaUrls: [] } });
      const post2 = await prisma.communityPost.create({ data: { authorId: author.id, content: 'Post kedua uji', mediaUrls: [] } });
      const comment = await prisma.postComment.create({ data: { postId: post2.id, authorId: author.id, content: 'Komentar kasar uji' } });
      const queue = await prisma.moderationQueueItem.create({
        data: { targetType: 'COMMENT', targetId: comment.id, reportReason: 'laporan warga' }
      });

      try {
        // Alasan dari daftar baku tampil persis di notifikasi penulis.
        await modSvc.deletePost(post1.id, mod.id, 'Spam atau promosi');
        assert.ok(
          sent.some((n) => n.userId === author.id && n.body.includes('Alasan: Spam atau promosi')),
          'alasan baku harus terlihat oleh penulis post'
        );

        // Alasan teks bebas di luar daftar baku tidak bocor ke penulis; diganti alasan baku umum.
        await modSvc.deletePost(post2.id, mod.id, 'catatan internal rahasia moderator');
        assert.ok(!sent.some((n) => n.body.includes('catatan internal rahasia')), 'teks bebas tidak boleh bocor ke penulis');
        assert.ok(sent.some((n) => n.body.includes('Melanggar pedoman komunitas')));

        // Moderasi komentar dari antrean dengan alasan baku menyimpan moderationReason dan mengirim notifikasi ke penulis komentar.
        await modSvc.review(queue.id, mod.id, 'REMOVE', 'Ujaran kebencian atau kata kasar');
        const freshComment = await prisma.postComment.findUniqueOrThrow({ where: { id: comment.id } });
        assert.equal(freshComment.status, 'REMOVED');
        assert.equal(freshComment.moderationReason, 'Ujaran kebencian atau kata kasar');
        assert.ok(
          sent.some((n) => n.userId === author.id && n.title.includes('Komentar') && n.body.includes('Ujaran kebencian atau kata kasar'))
        );
      } finally {
        await prisma.auditLog.deleteMany({ where: { entityId: { in: [post1.id, post2.id] } } });
        await prisma.moderationQueueItem.deleteMany({ where: { id: queue.id } });
        await prisma.postComment.deleteMany({ where: { id: comment.id } });
        await prisma.communityPost.deleteMany({ where: { id: { in: [post1.id, post2.id] } } });
      }
    });
  });

  describe('No. 53: pemulihan akun terhapus dalam 30 hari sebelum anonimisasi permanen', () => {
    it('hapus_akun_tahan_pii_30_hari_pulihkan_hanya_super_admin_dan_anonimkan_lewat_30_hari', async () => {
      const superAdmin = await makeUser(prisma);
      const regionalAdmin = await makeUser(prisma);
      const target1 = await makeUser(prisma);
      const target2 = await makeUser(prisma);
      await prisma.globalRoleAssignment.createMany({
        data: [
          { userId: superAdmin.id, role: 'SUPER_ADMIN' },
          { userId: regionalAdmin.id, role: 'REGIONAL_ADMIN' }
        ]
      });
      const pw = 'SandiPulih#2026';
      await prisma.user.update({ where: { id: target1.id }, data: { passwordHash: hashPassword(pw) } });
      await prisma.user.update({ where: { id: target2.id }, data: { passwordHash: hashPassword(pw) } });

      const jwt = new JwtService({});
      const cfg = {
        get: (k: string, def?: string) => {
          const map: Record<string, string> = {
            JWT_ACCESS_SECRET: 'rahasia-uji-akses',
            JWT_REFRESH_SECRET: 'rahasia-uji-refresh',
            JWT_ACCESS_TTL: '15m',
            JWT_REFRESH_TTL: '7d'
          };
          return map[k] ?? def;
        }
      };
      const auth = new AuthService(prisma, jwt, cfg as never, null as never, null as never);
      const usersSvc = new UsersService(prisma, auth);

      try {
        // 1) Pengguna menghapus akunnya sendiri: status DELETED, PII belum di-scrub selama 30 hari, login ditolak.
        await auth.deleteAccount(target1.id, { password: pw, reason: 'uji pemulihan' });
        const deleted1 = await prisma.user.findUniqueOrThrow({ where: { id: target1.id } });
        assert.equal(deleted1.status, 'DELETED');
        assert.ok(deleted1.deletedAt !== null);
        assert.equal(deleted1.anonymizedAt, null);
        assert.equal(deleted1.email, target1.email, 'email ditahan selama masa pemulihan 30 hari');
        await assert.rejects(() => auth.login(target1.email, pw), /Email atau kata sandi salah/);

        // 2) Mutasi admin biasa (C17) tetap menolak akun DELETED.
        await assert.rejects(() => usersSvc.updateStatus(target1.id, 'ACTIVE', superAdmin.id), /tidak ditemukan/);

        // 3) Admin Wilayah tidak boleh melihat daftar atau memulihkan akun terhapus.
        await assert.rejects(() => usersSvc.listRecoverableDeleted(regionalAdmin.id), /Hanya Super Admin/);
        await assert.rejects(() => usersSvc.restoreUser(target1.id, regionalAdmin.id), /Hanya Super Admin/);

        // 4) Super Admin melihat akun di daftar pemulihan lalu memulihkannya.
        const list = await usersSvc.listRecoverableDeleted(superAdmin.id);
        assert.ok(
          list.items.some((u) => u.id === target1.id),
          'target1 muncul di daftar pemulihan 30 hari'
        );

        const restored = await usersSvc.restoreUser(target1.id, superAdmin.id);
        assert.equal(restored.status, 'ACTIVE');
        const loginAfter = await auth.login(target1.email, pw);
        assert.ok('accessToken' in loginAfter, 'akun yang dipulihkan dapat masuk kembali');
        const audit = await prisma.auditLog.findFirst({
          where: { actorId: superAdmin.id, entityId: target1.id, action: 'ADMIN_USER_RESTORED' }
        });
        assert.ok(audit, 'pemulihan tercatat di AuditLog');

        // 5) Akun dihapus > 30 hari tidak bisa dipulihkan dan dapat dianonimkan permanen.
        await usersSvc.deleteUser(target2.id, superAdmin.id, 'uji kedaluwarsa');
        const oldDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
        await prisma.user.update({ where: { id: target2.id }, data: { deletedAt: oldDate } });

        await assert.rejects(() => usersSvc.restoreUser(target2.id, superAdmin.id), /Masa pemulihan 30 hari sudah berakhir/);

        const dryRun = await usersSvc.anonymizeExpiredDeletedUsers(new Date(), { dryRun: true });
        assert.ok(dryRun.userIds.includes(target2.id), 'dry-run mendeteksi target2');
        assert.equal(dryRun.anonymizedCount, 0);

        const applied = await usersSvc.anonymizeExpiredDeletedUsers(new Date(), { dryRun: false });
        assert.ok(applied.userIds.includes(target2.id));
        const anon = await prisma.user.findUniqueOrThrow({ where: { id: target2.id } });
        assert.equal(anon.name, 'Pengguna Terhapus');
        assert.equal(anon.email, `deleted+${target2.id}@deleted.invalid`);
        assert.ok(anon.anonymizedAt !== null, 'anonymizedAt terisi');
        await assert.rejects(() => usersSvc.restoreUser(target2.id, superAdmin.id), /sudah dianonimkan secara permanen/);
      } finally {
        await prisma.auditLog.deleteMany({ where: { entityId: { in: [target1.id, target2.id] } } });
        await prisma.userSession.deleteMany({ where: { userId: { in: [target1.id, target2.id] } } });
      }
    });
  });
});
