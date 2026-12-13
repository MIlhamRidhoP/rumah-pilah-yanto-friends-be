/**
 * PERBAIKAN-7 (UK03 + UG09, UL07, UG05): pembatalan pembayaran uang memberi tahu anggota, baris KOREKSI buku tabungan membawa
 * ringkasan setoran sumber, dan pencatat sebenarnya (metadata.recordedByUserId) terlihat sebagai `recordedByName`.
 * Berjalan di rumahpilah_test. Jalankan: pnpm exec tsx --test src/waste-transactions/waste-transactions-jejak-uang.spec.ts
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { CashSettlementsService } from '../cash-settlements/cash-settlements.service';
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
  makeDeposit,
  makeKomunitas,
  makeMembership,
  makeUser,
  trackDeposit
} from '../savings/test-support';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { WasteTransactionsService } from './waste-transactions.service';

type Sent = { userId: string; title: string; body: string };
let prisma: PrismaService;
const sent: Sent[] = [];
const settlementIds: string[] = [];
const DAY = 24 * 60 * 60 * 1000;

function build(ledgerWrite: boolean) {
  const emitter = new EventEmitter2();
  const pointsWallet = new PointsWalletService(prisma);
  const pending: Promise<unknown>[] = [];
  emitter.on('points.earn', (payload) => pending.push(pointsWallet.handlePointsEarn(payload)));
  const notifications = {
    notify: async (userId: string, _type: string, title: string, body: string) => {
      sent.push({ userId, title, body });
    }
  };
  const savings = new SavingsService(prisma, fakeConfig({ SAVINGS_LEDGER_WRITE: ledgerWrite ? 'true' : undefined }));
  const service = new WasteTransactionsService(
    prisma,
    emitter,
    pointsWallet,
    notifications as never,
    new PointRulesService(prisma),
    savings,
    new WasteCatalogService(prisma)
  );
  const settlements = new CashSettlementsService(prisma, service, pointsWallet, notifications as never);
  return { service, settlements, settle: () => Promise.all(pending.splice(0)) };
}

async function scenario() {
  const komunitas = await makeKomunitas(prisma);
  const anggotaUser = await makeUser(prisma);
  const anggota = await makeMembership(prisma, anggotaUser.id, komunitas.id, 'ANGGOTA');
  const pengurusUser = await makeUser(prisma);
  const pengurus = await makeMembership(prisma, pengurusUser.id, komunitas.id, 'PENGURUS');
  const petugasUser = await makeUser(prisma);
  const petugas = await makeMembership(prisma, petugasUser.id, komunitas.id, 'PETUGAS');
  const item = await makeCatalogItem(prisma, { komunitasId: komunitas.id, currentPrice: 3000, createdAt: new Date(Date.now() - 40 * DAY) });
  return {
    komunitas,
    anggotaUser,
    anggota,
    pengurusUser,
    petugas,
    petugasUser,
    item,
    pengurusAuth: authUser(pengurusUser.id, [{ membershipId: pengurus.id, komunitasId: komunitas.id, role: 'PENGURUS' }]),
    petugasAuth: authUser(petugasUser.id, [{ membershipId: petugas.id, komunitasId: komunitas.id, role: 'PETUGAS' }])
  };
}

const sentTo = (userId: string) => sent.filter((s) => s.userId === userId);

before(async () => {
  prisma = await createTestPrisma();
});
after(async () => {
  await prisma.cashSettlement.deleteMany({ where: { id: { in: settlementIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('UK03: batal tandai dibayar memberi tahu anggota', () => {
  it('batalkan_penanda_bayar_mengirim_notifikasi_ralat_dengan_nominal', async () => {
    const { service } = build(false);
    const s = await scenario();
    const d = await makeDeposit(prisma, {
      komunitasId: s.komunitas.id,
      petugasMembershipId: s.petugas.id,
      anggotaMembershipId: s.anggota.id,
      totalValue: 12000
    });
    await service.setCashPaid(d.id, true, s.pengurusAuth);
    assert.equal(sentTo(s.anggotaUser.id).length, 1);
    assert.match(sentTo(s.anggotaUser.id)[0].body, /Rp 12\.000.*sudah dibayarkan/);

    await service.setCashPaid(d.id, false, s.pengurusAuth);
    const msgs = sentTo(s.anggotaUser.id);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].title, 'Pembayaran uang setoran dibatalkan');
    assert.match(msgs[1].body, /Rp 12\.000/);
    assert.match(msgs[1].body, /dibatalkan/);
  });

  it('UG09_batalkan_penyelesaian_bank_sampah_mengirim_notifikasi_ralat', async () => {
    const { settlements } = build(false);
    const s = await scenario();
    const d = await makeDeposit(prisma, {
      komunitasId: s.komunitas.id,
      petugasMembershipId: s.petugas.id,
      anggotaMembershipId: s.anggota.id,
      totalValue: 12000
    });
    await prisma.wasteTransaction.update({ where: { id: d.id }, data: { cashPaidAt: new Date(), cashPaidAmount: 11000 } });
    const settlement = await prisma.cashSettlement.create({
      data: {
        komunitasId: s.komunitas.id,
        createdById: s.pengurusUser.id,
        totalReceived: 11000,
        items: { create: [{ transactionId: d.id, suggestedAmount: 11000, finalAmount: 11000, pointsBefore: 0, pointsAfter: 0 }] }
      }
    });
    settlementIds.push(settlement.id);

    await settlements.cancel(s.komunitas.id, settlement.id, s.pengurusAuth, 'Salah hitung uji');
    // Keputusan pemilik 10 Des: tepat SATU notifikasi per anggota terdampak ("Setoran Bank dibatalkan" berisi alasan);
    // notifikasi POINTS lama tidak lagi dikirim dari jalur batal penyelesaian.
    await new Promise((res) => setImmediate(res));
    const msgs = sentTo(s.anggotaUser.id);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].title, 'Setoran Bank dibatalkan');
    assert.match(msgs[0].body, /Salah hitung uji/);
  });
});

describe('UL07: KOREKSI buku tabungan membawa ringkasan setoran sumber', () => {
  it('koreksi_dan_hapus_menyebut_tanggal_timbang_dan_berat', async () => {
    const { service, settle } = build(true);
    const s = await scenario();
    const weighedAt = new Date(Date.UTC(2026, 10, 18, 3, 0, 0)); // 18 Nov 2026 10.00 WIB
    // Tanggal tetap 18 Nov 2026 dipertahankan: longgarkan batas hari mundur komunitas uji (bawaan 14 hari) agar tes tidak bergantung pada tanggal hari ini.
    await prisma.komunitas.update({ where: { id: s.komunitas.id }, data: { backdateLimitDays: 3650 } });
    const line = (qty: number) => ({
      catalogItemId: s.item.id,
      material: 'Bahan uji',
      wasteType: 'PLASTIK',
      qty,
      uom: 'KG',
      unitPrice: 3000
    });
    const created = await service.create(
      { komunitasId: s.komunitas.id, anggotaMembershipId: s.anggota.id, lines: [line(2)], weighedAt: weighedAt.toISOString() } as never,
      s.petugasAuth
    );
    trackDeposit(created.id);
    await settle();
    assert.equal(created.status, 'VERIFIED');

    await service.correctByStaff(created.id, { lines: [line(3)] } as never, s.pengurusAuth);
    await settle();
    await service.remove(created.id, s.pengurusAuth);

    const rows = await prisma.savingsLedgerEntry.findMany({ where: { membershipId: s.anggota.id }, orderBy: { seq: 'asc' } });
    assert.deepEqual(
      rows.map((r) => r.type),
      ['SETORAN', 'KOREKSI', 'KOREKSI']
    );
    assert.equal(rows[1].note, 'Koreksi nilai setoran (ditimbang 18 Nov 2026, 2 kg menjadi 3 kg)');
    assert.equal(rows[2].note, 'Setoran dihapus (ditimbang 18 Nov 2026, 3 kg)');
  });
});

describe('UG05: pencatat sebenarnya terlihat', () => {
  it('setoran_dicatat_pengurus_membawa_recordedByName_pengurus', async () => {
    const { service, settle } = build(false);
    const s = await scenario();
    const res = await service.create(
      {
        komunitasId: s.komunitas.id,
        anggotaMembershipId: s.anggota.id,
        lines: [{ catalogItemId: s.item.id, material: 'Bahan uji', wasteType: 'PLASTIK', qty: 1, uom: 'KG', unitPrice: 3000 }]
      } as never,
      s.pengurusAuth
    );
    trackDeposit(res.id);
    await settle();
    const detail = (await service.findOne(res.id, s.pengurusAuth)) as unknown as { recordedByName: string | null; petugasName: string };
    assert.equal(detail.recordedByName, s.pengurusUser.name);
    assert.equal(detail.petugasName, s.petugasUser.name, 'petugasName tetap (kontrak lama)');

    const list = await service.findMany({ komunitasId: s.komunitas.id } as never, s.pengurusAuth);
    const row = list.items.find((i) => i.id === res.id) as unknown as { recordedByName: string | null };
    assert.equal(row.recordedByName, s.pengurusUser.name);
  });

  it('setoran_lama_tanpa_recordedByUserId_bernilai_null', async () => {
    const { service } = build(false);
    const s = await scenario();
    const d = await makeDeposit(prisma, {
      komunitasId: s.komunitas.id,
      petugasMembershipId: s.petugas.id,
      anggotaMembershipId: s.anggota.id
    });
    const detail = (await service.findOne(d.id, s.pengurusAuth)) as unknown as { recordedByName: string | null };
    assert.equal(detail.recordedByName, null);
  });
});
