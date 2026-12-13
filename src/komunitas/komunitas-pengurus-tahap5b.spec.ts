/**
 * Pengurus tahap 5b: monitoring (pembanding, menunggu, saldoAkhir, poinDibagikan, diperbaruiPada), anomali (tingkat, abaikan dengan alasan,
 * detail data, SELISIH_PENYELESAIAN, KODE_TIDAK_DI_KATALOG, aturan gagal). Berjalan di rumahpilah_test; butuh migrasi 20261211130000_pengurus_tahap5b.
 * Jalankan lewat pembungkus uji: pnpm run test:pengurus-tahap5b
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { PrismaService } from '../prisma/prisma.service';
import {
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser,
  authUser,
  fakeConfig
} from '../savings/test-support';
import { SavingsService } from '../savings/savings.service';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { KomunitasService } from './komunitas.service';
import { ANOMALY_REASON_REQUIRED_MESSAGE, AnomaliService } from './anomali.service';
import { ReviewAnomalyDto } from './dto/review-anomaly.dto';
import { WeighSessionsService } from './weigh-sessions.service';
import { MonitoringService } from './monitoring.service';
import { RekapService } from './rekap.service';

type Role = 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';
const DAY = 86_400_000;
let prisma: PrismaService;
let anomali: AnomaliService;
let monitoring: MonitoringService;
const settlementIds: string[] = [];
const komunitasIds: string[] = [];

async function member(komunitasId: string, role: Role) {
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m };
}
const key = (d: Date) => new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10);
const old = () => new Date(Date.now() - 40 * DAY);

describe('Pengurus tahap 5b', () => {
  before(async () => {
    prisma = await createTestPrisma();
    anomali = new AnomaliService(prisma);
    monitoring = new MonitoringService(prisma, new RekapService(prisma), anomali);
  });
  after(async () => {
    await prisma.cashSettlement.deleteMany({ where: { id: { in: settlementIds } } });
    await prisma.savingsWithdrawalRequest.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  describe('Monitoring', () => {
    it('pembanding, menunggu, saldoAkhir, poinDibagikan, diperbaruiPada', async () => {
      const k = await makeKomunitas(prisma);
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const dep = (qty: number, status: 'VERIFIED' | 'SUBMITTED', weighedAt: Date) =>
        makeDepositWithLines(prisma, {
          komunitasId: k.id,
          petugasMembershipId: petugas.m.id,
          anggotaMembershipId: a.m.id,
          status,
          weighedAt,
          lines: [{ catalogItemId: item.id, qty, unitPrice: 1000 }]
        });
      const now = new Date();
      const wibNow = new Date(now.getTime() + 7 * 3600_000);
      const dow = wibNow.getUTCDay(); // 0 = Minggu
      const sinceMonday = (dow + 6) % 7;
      const lastWeekDay = new Date(now.getTime() - (sinceMonday + 3) * DAY); // Kamis minggu lalu
      await dep(10, 'VERIFIED', lastWeekDay);
      await dep(4, 'VERIFIED', now);
      await dep(99, 'SUBMITTED', now); // menunggu: bukan bagian angka
      const prevMonthDay = new Date(Date.UTC(wibNow.getUTCFullYear(), wibNow.getUTCMonth() - 1, 15, 3));
      await dep(7, 'VERIFIED', prevMonthDay);
      // buku: saldo dan poin
      await prisma.savingsLedgerEntry.create({
        data: { membershipId: a.m.id, type: 'SETORAN', amount: 5000, balanceAfter: 5000, occurredAt: prevMonthDay }
      });
      await prisma.savingsLedgerEntry.create({
        data: { membershipId: a.m.id, type: 'SETORAN', amount: 2000, balanceAfter: 7000, occurredAt: now }
      });
      await prisma.pointsLedgerEntry.create({
        data: { membershipId: a.m.id, type: 'EARN', points: 40, balanceAfter: 40, description: 'uji', createdAt: now }
      });
      // pencairan menunggu 3 hari
      komunitasIds.push(k.id);
      await prisma.savingsWithdrawalRequest.create({
        data: {
          membershipId: a.m.id,
          komunitasId: k.id,
          amount: 3000,
          requestedById: a.user.id,
          createdAt: new Date(now.getTime() - 3 * DAY - 1000)
        }
      });
      // sesi: hari ini belum dicek
      const res = await monitoring.get(k.id, {});
      assert.ok(Math.abs(new Date(res.diperbaruiPada).getTime() - Date.now()) < 60_000);

      const p = res.pembanding;
      assert.equal(p.mingguLalu.kg, 10);
      assert.equal(p.mingguLalu.nilai, 10_000);
      const monday = key(new Date(now.getTime() - sinceMonday * DAY));
      assert.equal(p.mingguBerjalan.mulai, monday);
      assert.equal(p.mingguBerjalan.sampai, key(now));
      assert.equal(p.mingguBerjalan.hariBerjalan, sinceMonday + 1);
      assert.equal(new Date(`${p.mingguLalu.mulai}T00:00:00Z`).getUTCDay(), 1); // Senin
      assert.equal(new Date(`${p.mingguLalu.akhir}T00:00:00Z`).getUTCDay(), 0); // Minggu
      assert.equal(p.mingguBerjalan.kg >= 4, true);
      assert.equal(p.bulanLalu?.kg, 7);
      assert.equal(p.bulanLalu?.bulan, key(prevMonthDay).slice(0, 7));
      assert.equal(p.bulanIni.bulan, key(now).slice(0, 7));
      assert.equal(p.bulanIni.sampai, key(now));
      assert.ok(p.periodeSebelumnya.sampai < res.dari);

      assert.deepEqual(res.menunggu.setoran, { jumlah: 1, kg: 99, nilai: 99_000, poin: 0 });
      assert.equal(res.menunggu.pencairan.jumlah, 1);
      assert.equal(res.menunggu.pencairan.nilai, 3000);
      assert.equal(res.menunggu.pencairan.tertuaHari, 3);
      assert.ok(res.menunggu.sesiBelumDicek && res.menunggu.sesiBelumDicek.jumlah >= 1);
      assert.equal(typeof res.menunggu.anomali.belumDitinjau, 'number');
      assert.equal(typeof res.menunggu.anomali.tinggi, 'number');

      const last = res.perBulan[res.perBulan.length - 1];
      assert.equal(last.saldoAkhir, 7000);
      assert.equal(last.poinDibagikan, 40);
      const prev = res.perBulan.find((b) => b.bulan === key(prevMonthDay).slice(0, 7))!;
      assert.equal(prev.saldoAkhir, 5000);
      assert.equal(res.perBulan[0].bulan <= prev.bulan, true);
    });

    it('tanpa data: bulanLalu null, saldoAkhir null, sesi/pencairan nol', async () => {
      const k = await makeKomunitas(prisma);
      await member(k.id, 'ANGGOTA');
      const res = await monitoring.get(k.id, {});
      assert.equal(res.pembanding.bulanLalu, null);
      assert.ok(res.perBulan.every((b) => b.saldoAkhir === null));
      assert.deepEqual(res.menunggu.sesiBelumDicek, { jumlah: 0, terlama: null });
      assert.equal(res.menunggu.pencairan.tertuaHari, null);
      assert.equal(res.menunggu.pencairan.jumlah, 0);
    });

    it('sesi yang sudah dicek tidak dihitung', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const a = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pengurus.m.id,
        anggotaMembershipId: a.m.id,
        status: 'VERIFIED',
        weighedAt: new Date(),
        lines: [{ catalogItemId: item.id, qty: 1, unitPrice: 1000 }]
      });
      assert.equal((await monitoring.get(k.id, {})).menunggu.sesiBelumDicek?.jumlah, 1);
      await prisma.weighSessionCheck.create({
        data: { komunitasId: k.id, sessionDate: new Date(`${key(new Date())}T00:00:00.000Z`), checkedById: pengurus.user.id }
      });
      assert.deepEqual((await monitoring.get(k.id, {})).menunggu.sesiBelumDicek, { jumlah: 0, terlama: null });
    });
  });

  describe('Anomali', () => {
    it('tingkat dari BE + summaryTingkat; detail BERAT_TIDAK_LAZIM; pencatat; diperiksaPada', async () => {
      const k = await makeKomunitas(prisma);
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const dep = (qty: number, weighedAt: Date) =>
        makeDepositWithLines(prisma, {
          komunitasId: k.id,
          petugasMembershipId: petugas.m.id,
          anggotaMembershipId: a.m.id,
          status: 'VERIFIED',
          weighedAt,
          lines: [{ catalogItemId: item.id, qty, unitPrice: 1000 }]
        });
      await dep(10, new Date(Date.now() - 10 * DAY));
      await dep(20, new Date(Date.now() - 5 * DAY));
      await dep(2, new Date(Date.now() - 200 * DAY)); // di luar 90 hari
      const heavy = await dep(60, new Date());
      const res = await anomali.list(k.id, {});
      assert.ok(Math.abs(new Date(res.diperiksaPada).getTime() - Date.now()) < 60_000);
      assert.deepEqual(res.aturanGagal, []);
      const it = res.items.find((i) => i.id === `BERAT_TIDAK_LAZIM:${heavy.id}`)!;
      assert.equal(it.tingkat, 'TINGGI');
      assert.equal(it.title.rataRataAnggotaKg, 15);
      assert.equal(it.title.jumlahSetoranAcuan, 2);
      assert.equal(it.title.kelipatan, 4);
      assert.deepEqual(it.title.pencatat, { name: petugas.user.name, role: 'PETUGAS' });
      assert.equal((it.title.jenis as { name: string }).name, item.name);
      assert.equal((it.title.jenis as { sku: string }).sku, item.sku);
      assert.equal(typeof it.title.weighedAt, 'string');
      assert.equal(it.title.memberName, a.user.name);
      assert.equal(res.summaryTingkat.TINGGI.open, 1);
      assert.equal(res.summaryTingkat.SEDANG.total, 0);
      assert.equal(res.summaryTingkat.RENDAH.total, 0);
    });

    it('anggota tanpa riwayat: rataRataAnggotaKg null, kelipatan null', async () => {
      const k = await makeKomunitas(prisma);
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const t = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: a.m.id,
        status: 'VERIFIED',
        weighedAt: new Date(),
        lines: [{ catalogItemId: item.id, qty: 70, unitPrice: 1000 }]
      });
      const it = (await anomali.list(k.id, {})).items.find((i) => i.id === `BERAT_TIDAK_LAZIM:${t.id}`)!;
      assert.equal(it.title.rataRataAnggotaKg, null);
      assert.equal(it.title.jumlahSetoranAcuan, 0);
      assert.equal(it.title.kelipatan, null);
    });

    it('abaikan dengan alasan: validasi, penyimpanan, audit ANOMALY_DISMISSED, bentuk reviewed', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugasRef = await member(k.id, 'PETUGAS');
      const depRef = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugasRef.m.id,
        anggotaMembershipId: null,
        lines: []
      });
      const ref = { kind: 'SETORAN_GANDA', refId: depRef.id };
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { ...ref, action: 'DISMISSED' }),
        (e: Error) => e instanceof BadRequestException && e.message === ANOMALY_REASON_REQUIRED_MESSAGE && e.message === 'Pilih alasan.'
      );
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { ...ref, action: 'DISMISSED', reason: 'LAINNYA' }),
        BadRequestException
      );
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { ...ref, action: 'DISMISSED', reason: 'LAINNYA', reasonText: '   ' }),
        BadRequestException
      );
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { ...ref, action: 'DISMISSED', reason: 'NGAWUR' }),
        BadRequestException
      );
      await assert.rejects(anomali.markReviewed(k.id, pengurus.user.id, { ...ref, action: 'HAPUS' }), BadRequestException);
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { ...ref, action: 'DISMISSED', reason: 'LAINNYA', reasonText: 'x'.repeat(201) }),
        BadRequestException
      );
      const ok = await anomali.markReviewed(k.id, pengurus.user.id, {
        ...ref,
        action: 'DISMISSED',
        reason: 'DATA_BENAR',
        reasonText: 'diabaikan'
      });
      assert.equal(ok.reviewed.action, 'DISMISSED');
      assert.equal(ok.reviewed.reason, 'DATA_BENAR');
      assert.equal(ok.reviewed.reasonText, null); // teks hanya untuk LAINNYA
      const other = await anomali.markReviewed(k.id, pengurus.user.id, {
        ...ref,
        action: 'DISMISSED',
        reason: 'LAINNYA',
        reasonText: ' Barang titipan '
      });
      assert.equal(other.reviewed.reasonText, 'Barang titipan');
      const dismissLog = await prisma.auditLog.findFirst({
        where: { komunitasId: k.id, action: 'ANOMALY_DISMISSED' },
        orderBy: { createdAt: 'desc' }
      });
      assert.deepEqual((dismissLog?.diff as Record<string, unknown>).reason, 'LAINNYA');
      assert.equal((dismissLog?.diff as Record<string, unknown>).reasonText, 'Barang titipan');
      // tinjau biasa menimpa dan mengosongkan alasan
      const rev = await anomali.markReviewed(k.id, pengurus.user.id, { ...ref, reason: 'DATA_BENAR' });
      assert.equal(rev.reviewed.action, 'REVIEWED');
      assert.equal(rev.reviewed.reason, null);
      assert.equal(await prisma.anomalyReview.count({ where: { komunitasId: k.id } }), 1);
      assert.ok(await prisma.auditLog.findFirst({ where: { komunitasId: k.id, action: 'ANOMALY_REVIEWED' } }));
    });

    it('DTO: action/reason/reasonText divalidasi', async () => {
      const errs = async (plain: Record<string, unknown>) =>
        (await validate(plainToInstance(ReviewAnomalyDto, { kind: 'SETORAN_GANDA', refId: 'x', ...plain }))).flatMap((e) =>
          Object.values(e.constraints ?? {})
        );
      assert.deepEqual(await errs({}), []);
      assert.deepEqual(await errs({ action: 'DISMISSED', reason: 'SALAH_DETEKSI', reasonText: 'ok' }), []);
      assert.ok((await errs({ action: 'X' })).length > 0);
      assert.ok((await errs({ reason: 'X' })).length > 0);
      assert.ok((await errs({ reasonText: 'x'.repeat(201) })).length > 0);
      assert.deepEqual(await errs({ kind: 'SELISIH_PENYELESAIAN' }), []);
      assert.deepEqual(await errs({ kind: 'KODE_TIDAK_DI_KATALOG' }), []);
    });

    it('item yang diabaikan: reviewed memuat action/reason dan masuk hitungan selesai (bukan open)', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const a = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const t = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: pengurus.m.id,
        anggotaMembershipId: a.m.id,
        status: 'VERIFIED',
        weighedAt: new Date(),
        lines: [{ catalogItemId: item.id, qty: 80, unitPrice: 1000 }]
      });
      await anomali.markReviewed(k.id, pengurus.user.id, {
        kind: 'BERAT_TIDAK_LAZIM',
        refId: t.id,
        action: 'DISMISSED',
        reason: 'SUDAH_DITANGANI'
      });
      const res = await anomali.list(k.id, { status: 'reviewed' });
      assert.equal(res.items.length, 1);
      assert.equal(res.items[0].reviewed?.action, 'DISMISSED');
      assert.equal(res.items[0].reviewed?.reason, 'SUDAH_DITANGANI');
      assert.equal(res.summaryTingkat.TINGGI.open, 0);
      assert.equal(res.summaryTingkat.TINGGI.reviewed, 1);
    });

    it('SELISIH_PENYELESAIAN (flagged) dan KODE_TIDAK_DI_KATALOG', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const t1 = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: a.m.id,
        status: 'VERIFIED',
        weighedAt: new Date(),
        lines: [{ catalogItemId: item.id, qty: 10, unitPrice: 1000 }]
      });
      const t2 = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: a.m.id,
        status: 'VERIFIED',
        weighedAt: new Date(),
        lines: [{ catalogItemId: item.id, qty: 10, unitPrice: 1000 }]
      });
      const s = await prisma.cashSettlement.create({
        data: {
          komunitasId: k.id,
          createdById: pengurus.user.id,
          totalReceived: 15_000,
          items: {
            create: [
              { transactionId: t1.id, suggestedAmount: 10_000, finalAmount: 5_000, adjusted: true }, // 50% > 30%: flagged
              { transactionId: t2.id, suggestedAmount: 10_000, finalAmount: 10_000 }
            ]
          }
        }
      });
      settlementIds.push(s.id);
      // setoran dengan baris tanpa katalog
      await prisma.wasteTransactionLine.create({
        data: {
          transactionId: t2.id,
          catalogItemId: null,
          material: 'Botol aneh',
          wasteType: 'PLASTIK',
          qty: 2,
          uom: 'KG',
          unitPrice: 0,
          subtotal: 0
        }
      });
      const res = await anomali.list(k.id, {});
      const sp = res.items.find((i) => i.id === `SELISIH_PENYELESAIAN:${s.id}`)!;
      assert.equal(sp.tingkat, 'SEDANG');
      assert.equal(sp.refType, 'CASH_SETTLEMENT');
      assert.equal(sp.title.flaggedCount, 1);
      assert.equal(sp.title.itemCount, 2);
      assert.equal(sp.title.memberName, a.user.name);
      assert.deepEqual(sp.title.pencatat, { name: pengurus.user.name, role: 'PENGURUS' });
      assert.equal((sp.title.items as { difference: number }[])[0].difference, -5000);
      const kd = res.items.find((i) => i.id === `KODE_TIDAK_DI_KATALOG:${t2.id}`)!;
      assert.equal(kd.tingkat, 'RENDAH');
      assert.equal((kd.title.lines as { material: string }[])[0].material, 'Botol aneh');
      assert.equal(kd.title.memberName, a.user.name);
      assert.deepEqual(kd.title.pencatat, { name: petugas.user.name, role: 'PETUGAS' });
      assert.equal(res.summaryTingkat.SEDANG.open, 1);
      assert.equal(res.summaryTingkat.RENDAH.open, 1);
      // tanpa flagged: tidak muncul; dibatalkan: tidak muncul
      await prisma.cashSettlement.update({ where: { id: s.id }, data: { status: 'CANCELLED' } });
      assert.equal((await anomali.list(k.id, {})).summary.SELISIH_PENYELESAIAN.total, 0);
    });

    it('aturan gagal: aturanGagal berisi jenisnya, item aturan lain tetap dikirim', async () => {
      const k = await makeKomunitas(prisma);
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const t = await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: a.m.id,
        status: 'VERIFIED',
        weighedAt: new Date(),
        lines: [{ catalogItemId: item.id, qty: 60, unitPrice: 1000 }]
      });
      const broken = new AnomaliService(prisma);
      (broken as unknown as Record<string, unknown>).setoranGanda = async () => {
        throw new Error('simulasi gagal');
      };
      const orig = console.error;
      console.error = () => undefined;
      try {
        const res = await broken.list(k.id, {});
        assert.deepEqual(res.aturanGagal, ['SETORAN_GANDA']);
        assert.ok(res.items.some((i) => i.id === `BERAT_TIDAK_LAZIM:${t.id}`));
        assert.ok(typeof res.diperiksaPada === 'string');
        const mon = new MonitoringService(prisma, new RekapService(prisma), broken);
        assert.equal(typeof (await mon.get(k.id, {})).menunggu.anomali.belumDitinjau, 'number');
      } finally {
        console.error = orig;
      }
      assert.deepEqual((await anomali.list(k.id, {})).aturanGagal, []);
    });
  });

  describe('Data teks desain anomali', () => {
    const dep = (k: { id: string }, petugasId: string, anggotaId: string, itemId: string, qty: number, weighedAt: Date) =>
      makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugasId,
        anggotaMembershipId: anggotaId,
        status: 'VERIFIED',
        weighedAt,
        lines: [{ catalogItemId: itemId, qty, unitPrice: 1000 }]
      });

    it('BERAT_TIDAK_LAZIM.rentangBiasaKg: persentil 25 dan 75 acuan 90 hari; null bila acuan < 3', async () => {
      const k = await makeKomunitas(prisma);
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const b = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      await dep(k, petugas.m.id, a.m.id, item.id, 4, new Date(Date.now() - 30 * DAY));
      await dep(k, petugas.m.id, a.m.id, item.id, 5, new Date(Date.now() - 20 * DAY));
      await dep(k, petugas.m.id, a.m.id, item.id, 6, new Date(Date.now() - 10 * DAY));
      await dep(k, petugas.m.id, a.m.id, item.id, 3, new Date(Date.now() - 200 * DAY)); // di luar jendela
      const heavyA = await dep(k, petugas.m.id, a.m.id, item.id, 60, new Date());
      await dep(k, petugas.m.id, b.m.id, item.id, 5, new Date(Date.now() - 10 * DAY));
      await dep(k, petugas.m.id, b.m.id, item.id, 6, new Date(Date.now() - 5 * DAY));
      const heavyB = await dep(k, petugas.m.id, b.m.id, item.id, 60, new Date());
      const res = await anomali.list(k.id, {});
      const ia = res.items.find((i) => i.id === `BERAT_TIDAK_LAZIM:${heavyA.id}`)!;
      assert.deepEqual(ia.title.rentangBiasaKg, { bawah: 4.5, atas: 5.5 });
      const ib = res.items.find((i) => i.id === `BERAT_TIDAK_LAZIM:${heavyB.id}`)!;
      assert.equal(ib.title.jumlahSetoranAcuan, 2);
      assert.equal(ib.title.rentangBiasaKg, null);
    });

    it('KODE_TIDAK_DI_KATALOG.lines[].jenisTerdekat: item aktif paling mirip; null bila skor rendah', async () => {
      const k = await makeKomunitas(prisma);
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const target = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      await prisma.wasteCatalogItem.update({ where: { id: target.id }, data: { name: 'Botol Plastik PET' } });
      const arsip = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      await prisma.wasteCatalogItem.update({ where: { id: arsip.id }, data: { name: 'Botol plastik pet bening', status: 'ARCHIVED' } });
      const t = await dep(k, petugas.m.id, a.m.id, target.id, 2, new Date());
      await prisma.wasteTransactionLine.createMany({
        data: ['botol, plastik (pet)!', 'Qwxzv Jjkkl'].map((material) => ({
          transactionId: t.id,
          catalogItemId: null,
          material,
          wasteType: 'PLASTIK' as const,
          qty: 1,
          uom: 'KG' as const,
          unitPrice: 0,
          subtotal: 0
        }))
      });
      const kd = (await anomali.list(k.id, {})).items.find((i) => i.id === `KODE_TIDAK_DI_KATALOG:${t.id}`)!;
      const lines = kd.title.lines as { material: string; jenisTerdekat: { id: string; sku: string; name: string } | null }[];
      assert.deepEqual(lines.find((l) => l.material === 'botol, plastik (pet)!')!.jenisTerdekat, {
        id: target.id,
        sku: target.sku,
        name: 'Botol Plastik PET'
      });
      assert.equal(lines.find((l) => l.material === 'Qwxzv Jjkkl')!.jenisTerdekat, null);
    });

    it('SETORAN_GANDA: pertama dan kedua memuat id, weighedAt, createdAt; jenis baris terberat', async () => {
      const k = await makeKomunitas(prisma);
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const at = new Date(Date.now() - 2 * 3600_000);
      const first = await dep(k, petugas.m.id, a.m.id, item.id, 5, at);
      const second = await dep(k, petugas.m.id, a.m.id, item.id, 5, at);
      const gd = (await anomali.list(k.id, {})).items.find((i) => i.id === `SETORAN_GANDA:${second.id}`)!;
      const pertama = gd.title.pertama as { id: string; weighedAt: string; createdAt: string };
      const kedua = gd.title.kedua as { id: string; weighedAt: string; createdAt: string };
      assert.equal(pertama.id, first.id);
      assert.equal(kedua.id, second.id);
      assert.equal(pertama.weighedAt, at.toISOString());
      assert.equal(pertama.createdAt, first.createdAt.toISOString());
      assert.equal(kedua.createdAt, second.createdAt.toISOString());
      assert.deepEqual(gd.title.jenis, { sku: item.sku, name: item.name });
    });

    it('markReviewed: refId harus milik komunitas itu, bila tidak 404', async () => {
      const k = await makeKomunitas(prisma);
      const lain = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const petugasLain = await member(lain.id, 'PETUGAS');
      const tx = await makeDepositWithLines(prisma, {
        komunitasId: lain.id,
        petugasMembershipId: petugasLain.m.id,
        anggotaMembershipId: null,
        lines: []
      });
      for (const kind of ['BERAT_TIDAK_LAZIM', 'SETORAN_GANDA', 'MENUNGGU_LAMA', 'KODE_TIDAK_DI_KATALOG', 'KOREKSI_BERULANG']) {
        await assert.rejects(anomali.markReviewed(k.id, pengurus.user.id, { kind, refId: tx.id }), NotFoundException);
      }
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { kind: 'SELISIH_KERTAS', refId: '2026-01-01' }),
        NotFoundException
      );
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { kind: 'SELISIH_KERTAS', refId: 'bukan-tanggal' }),
        NotFoundException
      );
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { kind: 'PENARIKAN_DITOLAK', refId: 'tidak-ada' }),
        NotFoundException
      );
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { kind: 'SELISIH_PENYELESAIAN', refId: 'tidak-ada' }),
        NotFoundException
      );
      // audit milik komunitas lain ditolak; milik sendiri lolos
      const logLain = await prisma.auditLog.create({
        data: {
          action: 'WITHDRAWAL_INSUFFICIENT_BALANCE',
          entityType: 'KomunitasMembership',
          entityId: petugasLain.m.id,
          komunitasId: lain.id,
          actorId: petugasLain.user.id
        }
      });
      const logSendiri = await prisma.auditLog.create({
        data: {
          action: 'WITHDRAWAL_INSUFFICIENT_BALANCE',
          entityType: 'KomunitasMembership',
          entityId: petugas.m.id,
          komunitasId: k.id,
          actorId: petugas.user.id
        }
      });
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { kind: 'PENARIKAN_DITOLAK', refId: logLain.id }),
        NotFoundException
      );
      assert.ok(await anomali.markReviewed(k.id, pengurus.user.id, { kind: 'PENARIKAN_DITOLAK', refId: logSendiri.id }));
      // pencatat: bukan anggota komunitas = 404; anggota = lolos
      const asing = await makeUser(prisma);
      await assert.rejects(
        anomali.markReviewed(k.id, pengurus.user.id, { kind: 'KOREKSI_BERULANG', refId: `recorder:${asing.id}:2026-12` }),
        NotFoundException
      );
      assert.ok(
        await anomali.markReviewed(k.id, pengurus.user.id, { kind: 'KOREKSI_BERULANG', refId: `recorder:${petugas.user.id}:2026-12` })
      );
      assert.equal(await prisma.anomalyReview.count({ where: { komunitasId: k.id, refId: tx.id } }), 0);
    });
  });

  describe('Pagar baca katalog lintas komunitas', () => {
    it('anggota komunitas lain ditolak (404) untuk daftar, detail, price-history, price-timeline; anggota sendiri dan item global boleh', async () => {
      const catalog = new WasteCatalogService(prisma);
      const k = await makeKomunitas(prisma);
      const lain = await makeKomunitas(prisma);
      const sendiri = await member(k.id, 'ANGGOTA');
      const orangLain = await member(lain.id, 'ANGGOTA');
      const nonaktif = await member(k.id, 'ANGGOTA');
      await prisma.komunitasMembership.update({ where: { id: nonaktif.m.id }, data: { status: 'INACTIVE' } });
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const authSendiri = authUser(sendiri.user.id, [{ membershipId: sendiri.m.id, komunitasId: k.id, role: 'ANGGOTA' }]);
      const authLain = authUser(orangLain.user.id, [{ membershipId: orangLain.m.id, komunitasId: lain.id, role: 'ANGGOTA' }]);
      const authNonaktif = authUser(nonaktif.user.id, [{ membershipId: nonaktif.m.id, komunitasId: k.id, role: 'ANGGOTA' }]);
      for (const bad of [authLain, authNonaktif]) {
        await assert.rejects(catalog.list({ komunitasId: k.id }, bad), NotFoundException);
        await assert.rejects(catalog.detail(item.id, bad), NotFoundException);
        await assert.rejects(catalog.priceHistory(item.id, bad), NotFoundException);
        await assert.rejects(catalog.priceTimeline(item.id, bad), NotFoundException);
      }
      assert.ok((await catalog.list({ komunitasId: k.id }, authSendiri)).items.some((i) => i.id === item.id));
      assert.equal((await catalog.detail(item.id, authSendiri)).id, item.id);
      assert.ok(await catalog.priceHistory(item.id, authSendiri));
      assert.ok(await catalog.priceTimeline(item.id, authSendiri));
      // admin global lolos; katalog global (tanpa komunitasId) terbuka untuk user login
      const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
      assert.equal((await catalog.detail(item.id, admin)).id, item.id);
      assert.ok(await catalog.list({}, authLain));
    });
  });

  describe('Pengurus/Petugas aktif terakhir tahan balapan', () => {
    it('dua penonaktifan Pengurus paralel: tepat satu berhasil, minimal satu Pengurus aktif', async () => {
      const svc = new KomunitasService(
        prisma,
        { invalidateSessions: async () => undefined } as never,
        { notify: async () => undefined } as never,
        null as never
      );
      for (let i = 0; i < 3; i++) {
        const k = await makeKomunitas(prisma);
        const p1 = await member(k.id, 'PENGURUS');
        const p2 = await member(k.id, 'PENGURUS');
        const hasil = await Promise.allSettled([
          svc.updateMemberStatus(k.id, p1.m.id, { status: 'INACTIVE', reason: 'uji' } as never),
          svc.updateMemberStatus(k.id, p2.m.id, { status: 'INACTIVE', reason: 'uji' } as never)
        ]);
        assert.equal(hasil.filter((h) => h.status === 'fulfilled').length, 1);
        assert.equal(await prisma.komunitasMembership.count({ where: { komunitasId: k.id, role: 'PENGURUS', status: 'ACTIVE' } }), 1);
      }
    });

    it('dua pengeluaran Pengurus paralel: tepat satu berhasil', async () => {
      const svc = new KomunitasService(
        prisma,
        { invalidateSessions: async () => undefined } as never,
        { notify: async () => undefined } as never,
        null as never
      );
      const k = await makeKomunitas(prisma);
      const p1 = await member(k.id, 'PENGURUS');
      const p2 = await member(k.id, 'PENGURUS');
      const hasil = await Promise.allSettled([svc.removeMember(k.id, p1.m.id), svc.removeMember(k.id, p2.m.id)]);
      assert.equal(hasil.filter((h) => h.status === 'fulfilled').length, 1);
      assert.equal(await prisma.komunitasMembership.count({ where: { komunitasId: k.id, role: 'PENGURUS', status: 'ACTIVE' } }), 1);
    });

    it('dua penurunan peran Pengurus paralel: tepat satu berhasil', async () => {
      const svc = new KomunitasService(
        prisma,
        { invalidateSessions: async () => undefined } as never,
        { notify: async () => undefined } as never,
        null as never
      );
      const k = await makeKomunitas(prisma);
      const p1 = await member(k.id, 'PENGURUS');
      const p2 = await member(k.id, 'PENGURUS');
      const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
      const hasil = await Promise.allSettled([
        svc.changeMemberRole(k.id, p1.m.id, { role: 'ANGGOTA', reason: 'Uji turun peran paralel' } as never, admin),
        svc.changeMemberRole(k.id, p2.m.id, { role: 'ANGGOTA', reason: 'Uji turun peran paralel' } as never, admin)
      ]);
      assert.equal(hasil.filter((h) => h.status === 'fulfilled').length, 1);
      assert.equal(await prisma.komunitasMembership.count({ where: { komunitasId: k.id, role: 'PENGURUS', status: 'ACTIVE' } }), 1);
    });
  });

  describe('Jejak saldo tidak cukup tanpa ganda', () => {
    it('keanggotaan + nominal + sumber sama dalam 5 menit hanya satu AuditLog', async () => {
      const k = await makeKomunitas(prisma);
      const a = await member(k.id, 'ANGGOTA');
      const svc = new SavingsService(prisma, fakeConfig({ SAVINGS_LEDGER_WRITE: 'true' }));
      const au = authUser(a.user.id, [{ membershipId: a.m.id, komunitasId: k.id, role: 'ANGGOTA' }]);
      const trace = (amount: number, source: string) =>
        (svc as unknown as { traceInsufficientBalance: (...x: unknown[]) => Promise<void> }).traceInsufficientBalance(
          au,
          k.id,
          a.m.id,
          amount,
          0,
          source
        );
      await trace(5000, 'PENARIKAN');
      await trace(5000, 'PENARIKAN');
      const hitung = () => prisma.auditLog.count({ where: { entityId: a.m.id, action: 'WITHDRAWAL_INSUFFICIENT_BALANCE' } });
      assert.equal(await hitung(), 1);
      await trace(6000, 'PENARIKAN');
      await trace(5000, 'PENGAJUAN');
      assert.equal(await hitung(), 3);
    });
  });

  describe('Rekap sesi: poin', () => {
    it('daftar, ringkasan, dan detail memuat points (VERIFIED) dan pendingPoints (menunggu), terpisah', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const a = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const mk = (status: 'VERIFIED' | 'SUBMITTED') =>
        makeDepositWithLines(prisma, {
          komunitasId: k.id,
          petugasMembershipId: pengurus.m.id,
          anggotaMembershipId: a.m.id,
          status,
          weighedAt: new Date(),
          lines: [{ catalogItemId: item.id, qty: 2, unitPrice: 1000 }]
        });
      const v = await mk('VERIFIED');
      const p = await mk('SUBMITTED');
      const earn = (transactionId: string, points: number) =>
        prisma.pointsLedgerEntry.create({
          data: { membershipId: a.m.id, transactionId, type: 'EARN', points, balanceAfter: points, description: 'uji' }
        });
      await earn(v.id, 25);
      await earn(p.id, 7);
      const svc = new WeighSessionsService(prisma);
      const actor = authUser(pengurus.user.id, [{ membershipId: pengurus.m.id, komunitasId: k.id, role: 'PENGURUS' }]);
      const list = await svc.listSessions(k.id, {}, actor);
      assert.equal(list.items[0].points, 25);
      assert.equal(list.items[0].pendingPoints, 7);
      assert.equal(list.items[0].totalPoints, 25);
      assert.equal(list.summary.points, 25);
      assert.equal(list.summary.pendingPoints, 7);
      const detail = await svc.getSessionDetail(k.id, key(new Date()), actor);
      assert.equal(detail.points, 25);
      assert.equal(detail.pendingPoints, 7);
      assert.equal(detail.pending.points, 7);
      assert.equal(detail.members[0].points, 25);
      assert.equal(detail.members[0].pendingPoints, 7);
    });
  });
});
