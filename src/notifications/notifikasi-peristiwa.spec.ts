/**
 * PERBAIKAN-10 (UQ07, UX16, UZ09/UL08, UP15, UI09, UI11, UX04, UX06, UY11/UI04): notifikasi in-app untuk peristiwa yang dulu diam.
 * Notifikasi dipalsukan (ditangkap), semua data lain di rumahpilah_test. Teks tidak boleh memuat nomor telepon atau alasan bebas.
 * Jalankan: pnpm test:notifikasi
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { AuthService } from '../auth/auth.service';
import { EventsService } from '../events/events.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { MarketOrdersService } from '../market/market-orders.service';
import { ModerationService } from '../moderation/moderation.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { SavingsService } from '../savings/savings.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  fakeConfig,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit
} from '../savings/test-support';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { WasteTransactionsService } from '../waste-transactions/waste-transactions.service';

type Sent = { userId: string; type: string; title: string; body: string; metadata?: Record<string, unknown> };
let prisma: PrismaService;
const sent: Sent[] = [];
const notifications = {
  notify: async (userId: string, type: string, title: string, body: string, metadata?: Record<string, unknown>) => {
    sent.push({ userId, type, title, body, metadata });
  }
};
const sentTo = (userId: string) => sent.filter((s) => s.userId === userId);
/** Notifikasi dikirim setelah commit tanpa ditunggu (void); beri giliran event loop sebelum memeriksa. */
const flush = () => new Promise((resolve) => setImmediate(resolve));
const DAY = 24 * 60 * 60 * 1000;

const eventIds: string[] = [];
const postIds: string[] = [];
const queueIds: string[] = [];
const marketKomunitasIds: string[] = [];

function wasteService(ledgerWrite = false) {
  const emitter = new EventEmitter2();
  const pointsWallet = new PointsWalletService(prisma);
  const pending: Promise<unknown>[] = [];
  emitter.on('points.earn', (payload) => pending.push(pointsWallet.handlePointsEarn(payload)));
  const savings = new SavingsService(
    prisma,
    fakeConfig({ SAVINGS_LEDGER_WRITE: ledgerWrite ? 'true' : undefined }),
    notifications as never
  );
  const service = new WasteTransactionsService(
    prisma,
    emitter,
    pointsWallet,
    notifications as never,
    new PointRulesService(prisma),
    savings,
    new WasteCatalogService(prisma)
  );
  return { service, savings, settle: () => Promise.all(pending.splice(0)) };
}

async function depositWorld(rewardDisplay: 'POINTS' | 'RUPIAH' | 'BOTH' = 'POINTS') {
  const komunitas = await makeKomunitas(prisma, 0);
  await prisma.komunitas.update({ where: { id: komunitas.id }, data: { rewardDisplay, name: `Bank Uji ${komunitas.slug}` } });
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const item = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 3000, createdAt: new Date(Date.now() - 40 * DAY) });
  return {
    komunitasId: komunitas.id,
    komunitasName: `Bank Uji ${komunitas.slug}`,
    anggotaUser,
    anggota,
    pengurusUser,
    pengurus,
    petugasUser,
    petugas,
    item,
    pengurusAuth: authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]),
    petugasAuth: authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }])
  };
}

before(async () => {
  prisma = await createTestPrisma();
});
after(async () => {
  await prisma.event.deleteMany({ where: { id: { in: eventIds } } });
  await prisma.moderationQueueItem.deleteMany({ where: { id: { in: queueIds } } });
  await prisma.auditLog.deleteMany({ where: { entityId: { in: postIds } } });
  await prisma.communityPost.deleteMany({ where: { id: { in: postIds } } });
  await prisma.marketOrder.deleteMany({ where: { komunitasId: { in: marketKomunitasIds } } });
  await prisma.marketProduct.deleteMany({ where: { komunitasId: { in: marketKomunitasIds } } });
  await prisma.marketOrderCounter.deleteMany({ where: { komunitasId: { in: marketKomunitasIds } } });
  await prisma.auditLog.deleteMany({ where: { entityType: 'Komunitas', entityId: { in: marketKomunitasIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('UQ07 + UX16: notifikasi setoran mengikuti mode dan menyebut komunitas', () => {
  it('verifikasi_di_mode_rupiah_menyebut_rupiah_dan_nama_komunitas', async () => {
    const { service } = wasteService();
    const s = await depositWorld('RUPIAH');
    const d = await makeDepositWithLines(prisma, {
      komunitasId: s.komunitasId,
      petugasMembershipId: s.petugas.id,
      anggotaMembershipId: s.anggota.id,
      lines: [{ catalogItemId: s.item.id, qty: 2, unitPrice: 3000 }]
    });
    await service.updateStatus(d.id, 'VERIFIED', s.petugasAuth);
    await flush();
    const [msg] = sentTo(s.anggotaUser.id);
    assert.ok(msg, 'anggota menerima notifikasi');
    assert.match(msg.body, /Rp 6\.000/);
    assert.ok(msg.body.includes(s.komunitasName), 'nama komunitas disebut');
    assert.doesNotMatch(msg.body, /poin/);
    assert.equal(msg.metadata?.komunitasId, s.komunitasId);
  });

  it('verifikasi_di_mode_poin_tetap_menyebut_poin', async () => {
    const { service } = wasteService();
    const s = await depositWorld('POINTS');
    const d = await makeDepositWithLines(prisma, {
      komunitasId: s.komunitasId,
      petugasMembershipId: s.petugas.id,
      anggotaMembershipId: s.anggota.id,
      lines: [{ catalogItemId: s.item.id, qty: 2, unitPrice: 3000 }]
    });
    await service.updateStatus(d.id, 'VERIFIED', s.petugasAuth);
    await flush();
    const [msg] = sentTo(s.anggotaUser.id);
    assert.match(msg.body, /poin/);
    assert.doesNotMatch(msg.body, /Rp/);
  });

  it('setoran_satuan_pcs_tidak_ditulis_kg', async () => {
    const { service } = wasteService();
    const s = await depositWorld('POINTS');
    const d = await makeDepositWithLines(prisma, {
      komunitasId: s.komunitasId,
      petugasMembershipId: s.petugas.id,
      anggotaMembershipId: s.anggota.id,
      lines: [{ catalogItemId: null, qty: 2, unitPrice: 0 }]
    });
    await prisma.wasteTransactionLine.updateMany({ where: { transactionId: d.id }, data: { uom: 'PCS' } });
    await prisma.wasteTransaction.update({ where: { id: d.id }, data: { totalWeightKg: 0 } });
    await service.updateStatus(d.id, 'REJECTED', s.petugasAuth, 'Tidak sesuai');
    await flush();
    const [msg] = sentTo(s.anggotaUser.id);
    assert.match(msg.body, /2 pcs/);
    assert.doesNotMatch(msg.body, /kg/);
  });

  it('hapus_setoran_terverifikasi_oleh_staf_mengirim_notifikasi_ralat', async () => {
    const { service, settle } = wasteService();
    const s = await depositWorld('BOTH');
    const d = await makeDepositWithLines(prisma, {
      komunitasId: s.komunitasId,
      petugasMembershipId: s.petugas.id,
      anggotaMembershipId: s.anggota.id,
      lines: [{ catalogItemId: s.item.id, qty: 2, unitPrice: 3000 }]
    });
    await service.updateStatus(d.id, 'VERIFIED', s.petugasAuth);
    await settle();
    await service.remove(d.id, s.pengurusAuth);
    await flush();
    const msgs = sentTo(s.anggotaUser.id);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].title, 'Setoran dihapus');
    assert.ok(msgs[1].body.includes(s.komunitasName));
    assert.match(msgs[1].body, /dibatalkan/);
  });
});

describe('UZ09/UL08: penarikan tabungan memberi tanda terima ke anggota', () => {
  it('penarikan_mengirim_nominal_dan_saldo_tanpa_catatan_bebas', async () => {
    const { service, savings, settle } = wasteService(true);
    const s = await depositWorld('RUPIAH');
    const d = await makeDepositWithLines(prisma, {
      komunitasId: s.komunitasId,
      petugasMembershipId: s.petugas.id,
      anggotaMembershipId: s.anggota.id,
      lines: [{ catalogItemId: s.item.id, qty: 5, unitPrice: 3000 }]
    });
    await service.updateStatus(d.id, 'VERIFIED', s.petugasAuth);
    await settle();
    sent.length = 0;

    const requestId = randomUUID();
    const input = { amount: 4000, requestId, note: 'CATATAN-PRIBADI 0812' };
    await savings.withdraw(s.pengurusAuth, s.anggota.id, input);
    await flush();
    const msgs = sentTo(s.anggotaUser.id);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].title, 'Penarikan tabungan');
    assert.match(msgs[0].body, /Rp 4\.000/);
    assert.match(msgs[0].body, /Rp 11\.000/, 'saldo sesudah penarikan');
    assert.ok(!msgs[0].body.includes('CATATAN-PRIBADI'), 'catatan bebas tidak masuk teks');

    await savings.withdraw(s.pengurusAuth, s.anggota.id, input);
    await flush();
    assert.equal(sentTo(s.anggotaUser.id).length, 1, 'permintaan ulang (replay) tidak mengirim notifikasi lagi');
  });
});

describe('UP15: setoran yang menunggu verifikasi diberitahukan ke verifikator', () => {
  it('setoran_petugas_untuk_diri_sendiri_memberi_tahu_pengurus', async () => {
    const { service } = wasteService();
    const s = await depositWorld('POINTS');
    const petugasAnggota = await makeMembership(prisma, s.petugasUser.id, s.komunitasId, 'ANGGOTA');
    const auth = authUser(s.petugasUser.id, [
      { membershipId: s.petugas.id, komunitasId: s.komunitasId, role: 'PETUGAS' },
      { membershipId: petugasAnggota.id, komunitasId: s.komunitasId, role: 'ANGGOTA' }
    ]);
    const created = await service.create(
      {
        komunitasId: s.komunitasId,
        anggotaMembershipId: petugasAnggota.id,
        wasteType: 'PLASTIK',
        lines: [{ catalogItemId: s.item.id, material: 'Plastik', qty: 1, uom: 'KG', unitPrice: 3000 }]
      } as never,
      auth
    );
    trackDeposit(created.id);
    assert.equal(created.status, 'SUBMITTED');
    await flush();
    const toPengurus = sentTo(s.pengurusUser.id);
    assert.equal(toPengurus.length, 1);
    assert.equal(toPengurus[0].title, 'Setoran menunggu verifikasi');
    assert.equal(toPengurus[0].metadata?.transactionId, created.id);
    assert.equal(sentTo(s.petugasUser.id).length, 0, 'pencatat tidak memberi tahu dirinya sendiri');
  });
});

describe('UI09: event memberi tahu peserta', () => {
  it('daftar_dan_beri_poin_mengirim_notifikasi', async () => {
    const service = new EventsService(prisma, new EventEmitter2(), new PointRulesService(prisma), notifications as never);
    const komunitas = await makeKomunitas(prisma);
    const user = await makeUser(prisma);
    const m = await makeMembership(prisma, user.id, komunitas.id, 'ANGGOTA');
    const e = await prisma.event.create({
      data: { title: 'Kerja Bakti Uji', description: 'Uji', startsAt: new Date(Date.now() + DAY), pointsReward: 2500 }
    });
    eventIds.push(e.id);
    const p = await service.register(
      e.id,
      { membershipId: m.id },
      authUser(user.id, [{ membershipId: m.id, komunitasId: komunitas.id, role: 'ANGGOTA' }])
    );
    await flush();
    assert.equal(sentTo(user.id).length, 1);
    assert.equal(sentTo(user.id)[0].type, 'EVENT');
    assert.ok(sentTo(user.id)[0].body.includes('Kerja Bakti Uji'));

    const adminAuth = { ...authUser(user.id, []), globalRole: 'SUPER_ADMIN' } as never;
    // L7 (audit 17 Des): kehadiran baru bisa dicentang setelah event mulai.
    await prisma.event.update({ where: { id: e.id }, data: { startsAt: new Date(Date.now() - 60_000) } });
    await service.setParticipantQualification(e.id, p.id, true, adminAuth);
    await service.awardPoints(e.id);
    await flush();
    const msgs = sentTo(user.id);
    assert.equal(msgs.length, 2);
    assert.match(msgs[1].body, /\+2\.500 poin/);
  });
});

describe('UI11: post yang dihapus moderator', () => {
  it('penulis_dan_pelapor_diberi_tahu_dan_laporan_tertunda_ditutup', async () => {
    const service = new ModerationService(prisma, notifications as never);
    const author = await makeUser(prisma);
    const reporter = await makeUser(prisma);
    const mod = await makeUser(prisma);
    const post = await prisma.communityPost.create({ data: { authorId: author.id, content: 'Isi post uji', mediaUrls: [] } });
    postIds.push(post.id);
    const report = await prisma.moderationQueueItem.create({
      data: { targetType: 'POST', targetId: post.id, reportReason: 'Spam', reportedById: reporter.id }
    });
    queueIds.push(report.id);

    await service.deletePost(post.id, mod.id, 'ALASAN-BEBAS-RAHASIA');
    await flush();
    const toAuthor = sentTo(author.id);
    assert.equal(toAuthor.length, 1);
    assert.equal(toAuthor[0].type, 'MODERATION');
    assert.ok(!toAuthor[0].body.includes('ALASAN-BEBAS-RAHASIA'), 'alasan bebas tidak masuk teks notifikasi');
    assert.equal(sentTo(reporter.id).length, 1, 'pelapor tahu laporannya ditindaklanjuti');
    const closed = await prisma.moderationQueueItem.findUniqueOrThrow({ where: { id: report.id } });
    assert.equal(closed.status, 'REMOVED');
    assert.equal(closed.reviewedById, mod.id);
  });
});

describe('UX04 + UX06: status komunitas diberitahukan ke Pengurus', () => {
  async function adminAndKomunitas() {
    const admin = await makeUser(prisma);
    // Butir 2: Admin Wilayah sungguhan di kecamatan fixture makeKomunitas ('Uji'); tanpa regionScope kini ditolak.
    await prisma.globalRoleAssignment.create({ data: { userId: admin.id, role: 'REGIONAL_ADMIN', regionScope: 'Uji' } });
    const k = await makeKomunitas(prisma);
    marketKomunitasIds.push(k.id);
    const pengurusUser = await makeUser(prisma);
    await makeMembership(prisma, pengurusUser.id, k.id, 'PENGURUS');
    const auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
    const service = new KomunitasService(prisma, auth, notifications as never, null as never);
    return { admin, k, pengurusUser, service, adminAuth: authUser(admin.id, [], 'REGIONAL_ADMIN') };
  }
  after(async () => {
    await prisma.globalRoleAssignment.deleteMany({ where: { user: { email: { startsWith: 'uji-' } } } });
  });

  it('disetujui_admin_memberi_tahu_pengurus', async () => {
    const w = await adminAndKomunitas();
    await w.service.verify(w.k.id, { status: 'APPROVED' }, w.adminAuth);
    await flush();
    const msgs = sentTo(w.pengurusUser.id);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].title, 'Komunitas disetujui');
  });

  it('suspend_dan_aktifkan_kembali_memberi_tahu_pengurus_dengan_alasan_admin', async () => {
    // Admin A2 (D2): alasan suspend/aktifkan kembali kini wajib dan ikut ke Pengurus lewat notifikasi ADMIN_CHANGE (ditulis langsung,
    // bukan lewat notifier tiruan); staf selain Pengurus tetap tidak menerima alasan bebas.
    const w = await adminAndKomunitas();
    await prisma.komunitas.update({ where: { id: w.k.id }, data: { verificationStatus: 'APPROVED' } });
    await w.service.suspend(w.k.id, { reason: 'ALASAN-SUSPEND-RAHASIA' }, w.adminAuth);
    await flush();
    const own = () =>
      prisma.notification.findMany({
        where: { userId: w.pengurusUser.id, title: 'Admin mengubah data komunitas' },
        orderBy: { createdAt: 'asc' }
      });
    let msgs = await own();
    assert.equal(msgs.length, 1);
    assert.ok(msgs[0].body.includes('ALASAN-SUSPEND-RAHASIA'));
    const suspendLog = await prisma.auditLog.findFirstOrThrow({ where: { entityId: w.k.id, action: 'KOMUNITAS_SUSPEND' } });
    assert.equal(suspendLog.komunitasId, w.k.id, 'AuditLog suspend memuat komunitasId');
    await w.service.unsuspend(w.k.id, w.adminAuth, 'Masalah sudah selesai');
    await flush();
    msgs = await own();
    assert.equal(msgs.length, 2);
    assert.ok(msgs[1].body.includes('Masalah sudah selesai'));
    await prisma.notification.deleteMany({ where: { userId: w.pengurusUser.id } });
  });
});

describe('UY11 + UI04: notifikasi Pasar untuk pembeli dan pemilik produk', () => {
  it('pesanan_baru_memberi_tahu_pembeli_dan_pemilik_produk_tanpa_nomor_telepon', async () => {
    const komunitasStub = { getNarahubung: async () => ({ name: 'Narahubung', phone: '081200009999' }) };
    const orders = new MarketOrdersService(prisma, notifications as never, komunitasStub as never);
    const k = await makeKomunitas(prisma);
    marketKomunitasIds.push(k.id);
    const pengurusUser = await makeUser(prisma);
    const pm = await makeMembership(prisma, pengurusUser.id, k.id, 'PENGURUS');
    const ownerUser = await makeUser(prisma);
    const om = await makeMembership(prisma, ownerUser.id, k.id, 'ANGGOTA');
    const buyerUser = await makeUser(prisma);
    const bm = await makeMembership(prisma, buyerUser.id, k.id, 'ANGGOTA');
    const p = await prisma.marketProduct.create({
      data: {
        komunitasId: k.id,
        name: 'Pot Uji',
        unit: 'pcs',
        price: 10000,
        stock: 5,
        status: 'ACTIVE',
        ownerType: 'ANGGOTA',
        ownerMembershipId: om.id
      }
    });
    const buyer = authUser(buyerUser.id, [{ membershipId: bm.id, komunitasId: k.id, role: 'ANGGOTA' }]);
    const created = await orders.create(buyer, k.id, { items: [{ productId: p.id, qty: 1 }], idempotencyKey: randomUUID() } as never);

    const toBuyer = sentTo(buyerUser.id);
    assert.equal(toBuyer.length, 1);
    assert.equal(toBuyer[0].title, 'Pesanan terkirim');
    const toOwner = sentTo(ownerUser.id);
    assert.equal(toOwner.length, 1);
    assert.ok(toOwner[0].body.includes('Pot Uji'));
    assert.equal(toOwner[0].metadata?.productOwner, true);

    const pengurus = authUser(pengurusUser.id, [{ membershipId: pm.id, komunitasId: k.id, role: 'PENGURUS' }]);
    await orders.changeStatus(pengurus, created.id, { status: 'CONFIRMED' } as never);
    assert.equal(sentTo(ownerUser.id).length, 2, 'pemilik produk tahu pesanan dikonfirmasi');
    for (const s of sent) assert.ok(!s.body.includes('081200009999'));
  });
});
