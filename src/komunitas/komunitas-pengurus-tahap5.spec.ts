/**
 * Pengurus tahap 5 (keputusan pemilik 11 Des No. 11, 13, 15-18): katalog (satuan terkunci, harga berlaku mulai, notifikasi harga, nama pelaku),
 * kuota staf, jejak penarikan ditolak saldo, anomali + tinjauan, monitoring, jejak audit "Admin pusat", saldo/poin di daftar anggota, setelan baru.
 * Berjalan di rumahpilah_test; butuh migrasi 20261211120000_pengurus_tahap5. Jalankan lewat pembungkus uji: pnpm run test:pengurus-tahap5
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { catalogCategoriesForFacilities } from '@green-community/types';
import { AuditLogService } from '../audit-log/audit-log.service';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import type { PrismaService } from '../prisma/prisma.service';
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
import { UpdatePriceDto } from '../waste-catalog/dto/update-price.dto';
import { jakartaDayStart, resolveEffectiveFrom, UOM_LOCKED_MESSAGE, WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import { AnomaliService } from './anomali.service';
import { UpdateKomunitasDto } from './dto/update-komunitas.dto';
import { KomunitasController } from './komunitas.controller';
import { KomunitasService } from './komunitas.service';
import { MonitoringService } from './monitoring.service';
import { RekapService } from './rekap.service';

type Role = 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';
const DAY = 86_400_000;
let prisma: PrismaService;
let catalog: WasteCatalogService;
let service: KomunitasService;
let anomali: AnomaliService;
let monitoring: MonitoringService;
let audit: AuditLogService;
const auth = { invalidateSessions: async () => undefined };
const notifications = { notify: async () => undefined };

async function member(komunitasId: string, role: Role) {
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}
const todayWib = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
async function errors<T extends object>(cls: new () => T, plain: Record<string, unknown>) {
  const errs = await validate(plainToInstance(cls, plain));
  return errs.flatMap((e) => Object.values(e.constraints ?? {}));
}
const old = () => new Date(Date.now() - 40 * DAY);

describe('Pengurus tahap 5', () => {
  before(async () => {
    prisma = await createTestPrisma();
    catalog = new WasteCatalogService(prisma);
    service = new KomunitasService(prisma, auth as never, notifications as never, null as never);
    anomali = new AnomaliService(prisma);
    monitoring = new MonitoringService(prisma, new RekapService(prisma), anomali);
    audit = new AuditLogService(prisma);
  });
  after(async () => {
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  describe('A. Katalog', () => {
    it('T2: ubah satuan ditolak 409 bila jenis sudah dipakai baris setoran; boleh bila belum dipakai', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const used = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const unused = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: null,
        lines: [{ catalogItemId: used.id, qty: 1, unitPrice: 1000 }]
      });
      await assert.rejects(
        catalog.update(used.id, { uom: 'PCS' } as never, pengurus.auth),
        (e: Error) => e instanceof ConflictException && e.message === UOM_LOCKED_MESSAGE
      );
      assert.equal(UOM_LOCKED_MESSAGE, 'Satuan tidak bisa diubah karena jenis ini sudah dipakai setoran. Buat jenis baru.');
      // satuan sama (tanpa perubahan) tetap lolos; jenis belum dipakai boleh berubah
      await catalog.update(used.id, { uom: 'KG', name: 'Nama baru' } as never, pengurus.auth);
      const changed = await catalog.update(unused.id, { uom: 'PCS' } as never, pengurus.auth);
      assert.equal(changed.uom, 'PCS');
    });

    it('detail dan daftar memuat usageCount dan scheduledPrice', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: null,
        lines: [{ catalogItemId: item.id, qty: 1, unitPrice: 1000 }]
      });
      assert.equal((await catalog.detail(item.id, pengurus.auth)).usageCount, 1);
      assert.equal((await catalog.detail(item.id, pengurus.auth)).scheduledPrice, null);
      await catalog.updatePrice(
        item.id,
        { price: 1500, effectiveFrom: new Date(Date.now() + 3 * DAY).toISOString() } as never,
        pengurus.auth
      );
      const list = await catalog.list({ komunitasId: k.id }, pengurus.auth);
      const row = list.items.find((i) => i.id === item.id)!;
      assert.equal(row.usageCount, 1);
      assert.equal(row.scheduledPrice?.price, 1500);
      assert.equal((await catalog.detail(item.id, pengurus.auth)).scheduledPrice?.price, 1500);
    });

    it('S2: ubah harga tidak mengaktifkan ulang jenis ARCHIVED; PENDING menjadi ACTIVE seperti dulu', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const archived = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000 });
      await prisma.wasteCatalogItem.update({ where: { id: archived.id }, data: { status: 'ARCHIVED', manuallyDisabledAt: new Date() } });
      const res = await catalog.updatePrice(archived.id, { price: 2000 } as never, pengurus.auth);
      assert.equal(res.status, 'ARCHIVED');
      assert.equal(Number(res.currentPrice), 2000);
      const pending = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: null });
      await prisma.wasteCatalogItem.update({ where: { id: pending.id }, data: { status: 'PENDING' } });
      assert.equal((await catalog.updatePrice(pending.id, { price: 500 } as never, pengurus.auth)).status, 'ACTIVE');
    });

    it('S4: create oleh Pengurus ditolak untuk kategori di luar fasilitas aktif; admin global bebas', async () => {
      const k = await makeKomunitas(prisma);
      await prisma.komunitas.update({ where: { id: k.id }, data: { facilities: ['PLASTIK'] } });
      const pengurus = await member(k.id, 'PENGURUS');
      const ok = catalogCategoriesForFacilities(['PLASTIK'])[0];
      const bad = (['KERTAS', 'KACA', 'LOGAM'] as const).find((c) => !catalogCategoriesForFacilities(['PLASTIK']).includes(c as never))!;
      const sku = `UJI-${Date.now()}`;
      await assert.rejects(
        catalog.create({ komunitasId: k.id, sku: `${sku}-x`, name: 'X', category: bad, uom: 'KG' } as never, pengurus.auth),
        (e: Error) => e instanceof BadRequestException && /fasilitas aktif/.test(e.message)
      );
      const made = await catalog.create({ komunitasId: k.id, sku: `${sku}-y`, name: 'Y', category: ok, uom: 'KG' } as never, pengurus.auth);
      assert.equal(made.category, ok);
      const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
      const adminMade = await catalog.create(
        { komunitasId: k.id, sku: `${sku}-z`, name: 'Z', category: bad, uom: 'KG', reason: 'Uji kategori admin' } as never,
        admin
      );
      assert.equal(adminMade.category, bad);
    });

    it('S14: riwayat harga memuat changedByName', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000 });
      await catalog.updatePrice(item.id, { price: 1200 } as never, pengurus.auth);
      const hist = await catalog.priceHistory(item.id, pengurus.auth);
      assert.equal(hist.items.length, 1);
      assert.equal(hist.items[0].changedByName, pengurus.user.name);
      assert.equal(hist.scheduled, null);
    });
  });

  describe('B. Harga berlaku mulai', () => {
    it('resolveEffectiveFrom: kosong/hari ini = langsung; kemarin ditolak; >366 hari ditolak; masa depan = jadwal', () => {
      const now = new Date('2026-12-11T05:00:00Z'); // 12:00 WIB
      assert.equal(resolveEffectiveFrom(undefined, now), null);
      assert.equal(resolveEffectiveFrom('2026-12-11', now), null);
      assert.equal(resolveEffectiveFrom('2026-12-11T10:00:00Z', now)?.toISOString(), '2026-12-11T10:00:00.000Z');
      assert.equal(resolveEffectiveFrom('2026-12-11T01:00:00Z', now), null); // sebelum sekarang tapi setelah 00.00 WIB
      assert.throws(() => resolveEffectiveFrom('2026-12-10', now), BadRequestException);
      assert.throws(() => resolveEffectiveFrom('2026-12-10T16:59:00Z', now), BadRequestException); // 23.59 WIB kemarin
      assert.equal(resolveEffectiveFrom('2026-12-12', now)?.toISOString(), '2026-12-11T17:00:00.000Z');
      assert.ok(resolveEffectiveFrom('2027-12-12', now)); // 366 hari
      assert.throws(() => resolveEffectiveFrom('2027-12-14', now), BadRequestException);
      assert.equal(jakartaDayStart(now).toISOString(), '2026-12-10T17:00:00.000Z');
    });

    it('DTO: effectiveFrom harus ISO 8601', async () => {
      assert.deepEqual(await errors(UpdatePriceDto, { price: 100, effectiveFrom: '2026-12-20' }), []);
      assert.ok((await errors(UpdatePriceDto, { price: 100, effectiveFrom: 'besok' })).length > 0);
    });

    it('hari ini = perilaku lama persis; kemarin ditolak 400; terlalu jauh ditolak 400', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000 });
      const row = await catalog.updatePrice(item.id, { price: 1100, effectiveFrom: todayWib() } as never, pengurus.auth);
      assert.equal(Number(row.currentPrice), 1100);
      assert.equal('scheduledPrice' in row, false);
      assert.equal(await prisma.wasteCatalogScheduledPrice.count({ where: { catalogItemId: item.id } }), 0);
      const kemarin = new Date(Date.now() - 2 * DAY).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' });
      await assert.rejects(catalog.updatePrice(item.id, { price: 1, effectiveFrom: kemarin } as never, pengurus.auth), BadRequestException);
      const jauh = new Date(Date.now() + 400 * DAY).toISOString();
      await assert.rejects(catalog.updatePrice(item.id, { price: 1, effectiveFrom: jauh } as never, pengurus.auth), BadRequestException);
    });

    it('masa depan: harga sekarang tetap, jadwal tersimpan + AuditLog CATALOG_PRICE_SCHEDULED; jadwal baru menggantikan; DELETE membatalkan', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000 });
      const at1 = new Date(Date.now() + 5 * DAY).toISOString();
      const r1 = (await catalog.updatePrice(item.id, { price: 1500, effectiveFrom: at1 } as never, pengurus.auth)) as unknown as {
        currentPrice: unknown;
        scheduledPrice: { id: string; price: number };
      };
      assert.equal(Number(r1.currentPrice), 1000);
      assert.equal(r1.scheduledPrice.price, 1500);
      const at2 = new Date(Date.now() + 9 * DAY).toISOString();
      const r2 = (await catalog.updatePrice(item.id, { price: 1800, effectiveFrom: at2 } as never, pengurus.auth)) as unknown as {
        scheduledPrice: { id: string };
      };
      const rows = await prisma.wasteCatalogScheduledPrice.findMany({ where: { catalogItemId: item.id }, orderBy: { createdAt: 'asc' } });
      assert.equal(rows.length, 2);
      assert.ok(rows[0].cancelledAt);
      assert.equal(rows[1].cancelledAt, null);
      assert.equal(r2.scheduledPrice.id, rows[1].id);
      const logs = await prisma.auditLog.findMany({ where: { entityId: item.id, action: 'CATALOG_PRICE_SCHEDULED' } });
      assert.equal(logs.length, 2);
      assert.equal(logs[0].komunitasId, k.id);
      const hist = await catalog.priceHistory(item.id, pengurus.auth);
      assert.equal(hist.scheduled?.price, 1800);
      assert.equal(hist.scheduled?.createdByName, pengurus.user.name);
      const tl = await catalog.priceTimeline(item.id, pengurus.auth);
      assert.equal(tl.scheduled?.price, 1800);
      assert.equal(await prisma.wasteCatalogPriceHistory.count({ where: { itemId: item.id } }), 0);
      await catalog.cancelScheduledPrice(item.id, pengurus.auth);
      assert.equal((await catalog.detail(item.id, pengurus.auth)).scheduledPrice, null);
      await assert.rejects(catalog.cancelScheduledPrice(item.id, pengurus.auth), NotFoundException);
      assert.equal(await prisma.auditLog.count({ where: { entityId: item.id, action: 'CATALOG_PRICE_SCHEDULE_CANCELLED' } }), 1);
      // bukan Pengurus komunitas lain
      const lain = await member((await makeKomunitas(prisma)).id, 'PENGURUS');
      await assert.rejects(catalog.updatePrice(item.id, { price: 5, effectiveFrom: at1 } as never, lain.auth), ForbiddenException);
    });

    it('jatuh tempo: diterapkan lazy saat dibaca; penilaian per tanggal timbang memakai harga lama sebelum dan baru sesudah; riwayat lama tidak berubah', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      await catalog.updatePrice(
        item.id,
        { price: 2000, effectiveFrom: new Date(Date.now() + 2 * DAY).toISOString() } as never,
        pengurus.auth
      );
      const effectiveFrom = new Date(Date.now() - 60 * 60 * 1000); // paksa jatuh tempo 1 jam lalu
      await prisma.wasteCatalogScheduledPrice.updateMany({ where: { catalogItemId: item.id }, data: { effectiveFrom } });
      // penilaian membaca harga terjadwal yang sudah jatuh tempo tanpa ada yang memanggil findOne lebih dulu
      const before = await catalog.priceAtDetailed([item.id], new Date(effectiveFrom.getTime() - 60_000), k.id);
      const after = await catalog.priceAtDetailed([item.id], new Date(effectiveFrom.getTime() + 60_000), k.id);
      assert.equal(before.get(item.id)?.price, 1000);
      assert.equal(after.get(item.id)?.price, 2000);
      const fresh = await catalog.findOne(item.id);
      assert.equal(Number(fresh.currentPrice), 2000);
      const sc = await prisma.wasteCatalogScheduledPrice.findFirstOrThrow({ where: { catalogItemId: item.id } });
      assert.ok(sc.appliedAt);
      const hist = await prisma.wasteCatalogPriceHistory.findMany({ where: { itemId: item.id } });
      assert.equal(hist.length, 1);
      assert.equal(Number(hist[0].price), 1000);
      assert.equal(hist[0].effectiveDate.getTime(), effectiveFrom.getTime());
      assert.equal(hist[0].changedById, pengurus.user.id);
      // idempoten: panggilan ulang tidak menulis dua kali
      assert.equal(await catalog.applyDueScheduledPrices({ itemIds: [item.id] }), 0);
      assert.equal(await prisma.wasteCatalogPriceHistory.count({ where: { itemId: item.id } }), 1);
      assert.equal(await prisma.auditLog.count({ where: { entityId: item.id, action: 'CATALOG_PRICE_CHANGED' } }), 1);
    });
  });

  describe('C. Notifikasi harga berubah', () => {
    it('bawaan mati: tidak ada notifikasi; menyala: satu per ANGGOTA aktif (langsung dan terjadwal), bukan nonaktif/staf', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const a1 = await member(k.id, 'ANGGOTA');
      const a2 = await member(k.id, 'ANGGOTA');
      const off = await member(k.id, 'ANGGOTA');
      await prisma.komunitasMembership.update({ where: { id: off.m.id }, data: { status: 'INACTIVE' } });
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000 });
      assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } })).priceChangeNotify, false);
      const countFor = (ids: string[]) =>
        prisma.notification.count({ where: { userId: { in: ids }, metadata: { path: ['kind'], equals: 'HARGA_BERUBAH' } } });
      const ids = [a1.user.id, a2.user.id, off.user.id, pengurus.user.id];
      await catalog.updatePrice(item.id, { price: 1100 } as never, pengurus.auth);
      assert.equal(await countFor(ids), 0);
      await prisma.komunitas.update({ where: { id: k.id }, data: { priceChangeNotify: true } });
      await catalog.updatePrice(item.id, { price: 1200 } as never, pengurus.auth);
      assert.equal(await countFor([a1.user.id]), 1);
      assert.equal(await countFor([a2.user.id]), 1);
      assert.equal(await countFor([off.user.id, pengurus.user.id]), 0);
      // harga sama: bukan perubahan, tidak ada notifikasi baru
      await catalog.updatePrice(item.id, { price: 1200 } as never, pengurus.auth);
      assert.equal(await countFor([a1.user.id]), 1);
      // terjadwal: notifikasi saat diterapkan, bukan saat dijadwalkan
      await catalog.updatePrice(
        item.id,
        { price: 1300, effectiveFrom: new Date(Date.now() + 2 * DAY).toISOString() } as never,
        pengurus.auth
      );
      assert.equal(await countFor([a1.user.id]), 1);
      await prisma.wasteCatalogScheduledPrice.updateMany({
        where: { catalogItemId: item.id, appliedAt: null },
        data: { effectiveFrom: new Date(Date.now() - 1000) }
      });
      assert.equal(await catalog.applyDueScheduledPrices({ itemIds: [item.id] }), 1);
      assert.equal(await countFor([a1.user.id]), 2);
      const n = await prisma.notification.findFirstOrThrow({ where: { userId: a1.user.id }, orderBy: { createdAt: 'desc' } });
      assert.match(n.body, /Rp 1\.300/);
    });
  });

  describe('D. Kuota staf', () => {
    it('S6: kuota tidak boleh di bawah jumlah aktif terpakai; null dan angka cukup boleh', async () => {
      const k = await makeKomunitas(prisma);
      await member(k.id, 'PENGURUS');
      await member(k.id, 'PENGURUS');
      await member(k.id, 'PETUGAS');
      await member(k.id, 'PETUGAS');
      await assert.rejects(
        service.update(k.id, { maxPetugas: 1 } as never),
        (e: Error) => e instanceof BadRequestException && /Petugas aktif \(2\)/.test(e.message)
      );
      await assert.rejects(
        service.update(k.id, { maxPengurus: 1 } as never),
        (e: Error) => e instanceof BadRequestException && /Pengurus aktif \(2\)/.test(e.message)
      );
      await service.update(k.id, { maxPetugas: 2, maxPengurus: null } as never);
      const row = await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } });
      assert.equal(row.maxPetugas, 2);
      assert.equal(row.maxPengurus, null);
    });
  });

  describe('E. Penarikan ditolak karena saldo', () => {
    it('jejak WITHDRAWAL_INSUFFICIENT_BALANCE ditulis tanpa mengubah galat', async () => {
      const { savings } = buildWasteService(prisma, { ledgerWrite: true });
      const k = await makeKomunitas(prisma);
      const a = await member(k.id, 'ANGGOTA');
      await prisma.komunitasMembership.update({ where: { id: a.m.id }, data: { withdrawExempt: true } });
      await assert.rejects(
        savings.createWithdrawalRequest(a.auth, a.m.id, { amount: 5000 }),
        (e: Error) => e instanceof BadRequestException && e.message === 'Saldo tabungan tidak cukup'
      );
      await prisma.savingsLedgerEntry.create({ data: { membershipId: a.m.id, type: 'SALDO_AWAL', amount: 3000, balanceAfter: 3000 } });
      await assert.rejects(
        savings.createWithdrawalRequest(a.auth, a.m.id, { amount: 6000 }),
        (e: Error) => e instanceof BadRequestException && /Saldo tersedia untuk diajukan adalah Rp 3\.000/.test(e.message)
      );
      const logs = await prisma.auditLog.findMany({
        where: { komunitasId: k.id, action: 'WITHDRAWAL_INSUFFICIENT_BALANCE' },
        orderBy: { createdAt: 'asc' }
      });
      assert.equal(logs.length, 2);
      assert.deepEqual(logs[0].diff, { komunitasId: k.id, membershipId: a.m.id, amount: 5000, balance: 0, source: 'PENGAJUAN' });
      assert.deepEqual(logs[1].diff, { komunitasId: k.id, membershipId: a.m.id, amount: 6000, balance: 3000, source: 'PENGAJUAN' });
      assert.equal(await prisma.savingsWithdrawalRequest.count({ where: { membershipId: a.m.id } }), 0);
    });
  });

  describe('J. Setelan baru', () => {
    it('bawaan; hanya Pengurus melihat; DTO memvalidasi rentang; perubahan masuk audit', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const view = (await service.findOneForViewer(k.id, pengurus.auth)) as Record<string, unknown>;
      assert.equal(view.priceChangeNotify, false);
      assert.equal(view.anomalyPendingDays, 3);
      assert.equal(view.anomalyCorrectionsPerDeposit, 2);
      assert.equal(view.anomalyCorrectionsPerRecorder, 3);
      assert.equal(view.anomalyPaperDiffTolerance, 0);
      const staff = (await service.findOneForViewer(k.id, petugas.auth)) as Record<string, unknown>;
      for (const key of [
        'priceChangeNotify',
        'anomalyPendingDays',
        'anomalyCorrectionsPerDeposit',
        'anomalyCorrectionsPerRecorder',
        'anomalyPaperDiffTolerance'
      ]) {
        assert.equal(key in staff, false, key);
      }
      assert.deepEqual(
        await errors(UpdateKomunitasDto, {
          priceChangeNotify: true,
          anomalyPendingDays: 60,
          anomalyCorrectionsPerDeposit: 20,
          anomalyCorrectionsPerRecorder: 100,
          anomalyPaperDiffTolerance: 10_000_000
        }),
        []
      );
      for (const bad of [
        { anomalyPendingDays: 0 },
        { anomalyPendingDays: 61 },
        { anomalyCorrectionsPerDeposit: 21 },
        { anomalyCorrectionsPerRecorder: 0 },
        { anomalyPaperDiffTolerance: -1 },
        { anomalyPaperDiffTolerance: 10_000_001 },
        { priceChangeNotify: 'ya' }
      ]) {
        assert.ok((await errors(UpdateKomunitasDto, bad)).length > 0, JSON.stringify(bad));
      }
      await service.update(
        k.id,
        { priceChangeNotify: true, anomalyPendingDays: 5, anomalyPaperDiffTolerance: 500 } as never,
        pengurus.user.id
      );
      const after = (await service.findOneForViewer(k.id, pengurus.auth)) as Record<string, unknown>;
      assert.equal(after.priceChangeNotify, true);
      assert.equal(after.anomalyPendingDays, 5);
      const log = await prisma.auditLog.findFirstOrThrow({ where: { komunitasId: k.id, action: 'KOMUNITAS_STAFF_LIMITS_CHANGED' } });
      assert.deepEqual((log.diff as Record<string, unknown>).anomalyPendingDays, { from: 3, to: 5 });
      assert.deepEqual((log.diff as Record<string, unknown>).priceChangeNotify, { from: false, to: true });
    });
  });

  describe('F. Anomali', () => {
    it('enam aturan dihitung dari data, ringkasan per jenis, tinjauan tandai/batal, filter status/kind', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const b = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      const dep = (anggota: string, qty: number, status: 'VERIFIED' | 'SUBMITTED', weighedAt: Date | null = new Date()) =>
        makeDepositWithLines(prisma, {
          komunitasId: k.id,
          petugasMembershipId: petugas.m.id,
          anggotaMembershipId: anggota,
          status,
          weighedAt,
          lines: [{ catalogItemId: item.id, qty, unitPrice: 1000 }]
        });
      const heavy = await dep(a.m.id, 60, 'VERIFIED');
      const dup1 = await dep(b.m.id, 2, 'VERIFIED');
      const dup2 = await dep(b.m.id, 2, 'VERIFIED');
      const pend = await dep(a.m.id, 1, 'SUBMITTED', null);
      await prisma.wasteTransaction.update({ where: { id: pend.id }, data: { createdAt: new Date(Date.now() - 5 * DAY) } });
      const recent = await dep(a.m.id, 1, 'SUBMITTED', null); // baru: bukan anomali
      for (let i = 0; i < 2; i++) {
        await prisma.auditLog.create({
          data: {
            actorId: petugas.user.id,
            action: 'WASTE_TRANSACTION_CORRECTED',
            entityType: 'WasteTransaction',
            entityId: heavy.id,
            komunitasId: k.id,
            diff: {}
          }
        });
      }
      await prisma.auditLog.create({
        data: {
          actorId: petugas.user.id,
          action: 'WASTE_TRANSACTION_CORRECTED',
          entityType: 'WasteTransaction',
          entityId: dup1.id,
          komunitasId: k.id,
          diff: {}
        }
      });
      await prisma.weighSessionNote.create({
        data: { komunitasId: k.id, sessionDate: new Date(`${todayWib()}T00:00:00.000Z`), paperTotal: 99_999, updatedById: pengurus.user.id }
      });
      const wd = await prisma.auditLog.create({
        data: {
          actorId: a.user.id,
          action: 'WITHDRAWAL_INSUFFICIENT_BALANCE',
          entityType: 'KomunitasMembership',
          entityId: a.m.id,
          komunitasId: k.id,
          diff: { komunitasId: k.id, membershipId: a.m.id, amount: 7000, balance: 1000, source: 'PENGAJUAN' }
        }
      });

      const res = await anomali.list(k.id, { status: 'all' });
      assert.deepEqual(Object.fromEntries(Object.entries(res.summary).map(([kind, s]) => [kind, s.total])), {
        BERAT_TIDAK_LAZIM: 1,
        SETORAN_GANDA: 1,
        MENUNGGU_LAMA: 1,
        KOREKSI_BERULANG: 2,
        SELISIH_KERTAS: 1,
        PENARIKAN_DITOLAK: 1,
        SELISIH_PENYELESAIAN: 0,
        KODE_TIDAK_DI_KATALOG: 0
      });
      assert.equal(res.totalOpen, 7);
      const byId = new Map(res.items.map((i) => [i.id, i]));
      const berat = byId.get(`BERAT_TIDAK_LAZIM:${heavy.id}`)!;
      assert.equal(berat.refType, 'WASTE_TRANSACTION');
      assert.equal(berat.title.weightKg, 60);
      assert.equal(berat.title.memberName, a.user.name);
      assert.equal(berat.reviewed, null);
      assert.ok(byId.has(`SETORAN_GANDA:${dup2.id}`));
      assert.equal(byId.has(`SETORAN_GANDA:${dup1.id}`), false);
      assert.ok(byId.has(`MENUNGGU_LAMA:${pend.id}`));
      assert.equal(byId.has(`MENUNGGU_LAMA:${recent.id}`), false);
      assert.equal(byId.get(`KOREKSI_BERULANG:${heavy.id}`)?.title.corrections, 2);
      const rec = res.items.find((i) => i.kind === 'KOREKSI_BERULANG' && i.refType === 'USER')!;
      assert.equal(rec.title.corrections, 3);
      assert.equal(rec.title.recorderName, petugas.user.name);
      const paper = byId.get(`SELISIH_KERTAS:${todayWib()}`)!;
      assert.equal(paper.title.paperTotal, 99_999);
      assert.equal(paper.title.systemTotal, 64_000);
      assert.equal(paper.title.difference, 35_999);
      const tolak = byId.get(`PENARIKAN_DITOLAK:${wd.id}`)!;
      assert.equal(tolak.title.amount, 7000);
      assert.equal(tolak.title.memberName, a.user.name);

      // tinjau
      const rv = await anomali.markReviewed(k.id, pengurus.user.id, { kind: 'BERAT_TIDAK_LAZIM', refId: heavy.id, note: 'Sudah dicek' });
      assert.equal(rv.reviewed.byName, pengurus.user.name);
      await anomali.markReviewed(k.id, pengurus.user.id, { kind: 'BERAT_TIDAK_LAZIM', refId: heavy.id, note: 'Catatan baru' });
      assert.equal(await prisma.anomalyReview.count({ where: { komunitasId: k.id } }), 1);
      const open = await anomali.list(k.id, { status: 'open' });
      assert.equal(
        open.items.some((i) => i.id === berat.id),
        false
      );
      assert.equal(open.totalOpen, 6);
      assert.deepEqual(open.summary.BERAT_TIDAK_LAZIM, { total: 1, open: 0, reviewed: 1 });
      const reviewed = await anomali.list(k.id, { status: 'reviewed' });
      assert.equal(reviewed.items.length, 1);
      assert.equal(reviewed.items[0].reviewed?.note, 'Catatan baru');
      const only = await anomali.list(k.id, { kind: 'SETORAN_GANDA', status: 'all' });
      assert.equal(only.items.length, 1);
      await anomali.unmarkReviewed(k.id, pengurus.user.id, { kind: 'BERAT_TIDAK_LAZIM', refId: heavy.id });
      assert.equal((await anomali.list(k.id, { status: 'open' })).totalOpen, 7);
      await assert.rejects(
        anomali.unmarkReviewed(k.id, pengurus.user.id, { kind: 'BERAT_TIDAK_LAZIM', refId: heavy.id }),
        NotFoundException
      );
      assert.equal(
        await prisma.auditLog.count({ where: { komunitasId: k.id, action: { in: ['ANOMALY_REVIEWED', 'ANOMALY_REVIEW_CLEARED'] } } }),
        3
      );
    });

    it('ambang mengikuti setelan komunitas; toleransi kertas; validasi kind/rentang', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: a.m.id,
        status: 'VERIFIED',
        weighedAt: new Date(),
        lines: [{ catalogItemId: item.id, qty: 30, unitPrice: 1000 }]
      });
      assert.equal((await anomali.list(k.id, {})).summary.BERAT_TIDAK_LAZIM.total, 0);
      await prisma.komunitas.update({ where: { id: k.id }, data: { unusualWeightKg: 20, anomalyPaperDiffTolerance: 100 } });
      assert.equal((await anomali.list(k.id, {})).summary.BERAT_TIDAK_LAZIM.total, 1);
      await prisma.weighSessionNote.create({
        data: { komunitasId: k.id, sessionDate: new Date(`${todayWib()}T00:00:00.000Z`), paperTotal: 30_050, updatedById: pengurus.user.id }
      });
      assert.equal((await anomali.list(k.id, {})).summary.SELISIH_KERTAS.total, 0); // selisih 50 <= 100
      await prisma.komunitas.update({ where: { id: k.id }, data: { anomalyPaperDiffTolerance: 10 } });
      assert.equal((await anomali.list(k.id, {})).summary.SELISIH_KERTAS.total, 1);
      await assert.rejects(anomali.list(k.id, { kind: 'NGAWUR' }), BadRequestException);
      await assert.rejects(anomali.list(k.id, { status: 'x' }), BadRequestException);
      await assert.rejects(anomali.list(k.id, { from: '2025-01-01', to: '2026-12-11' }), (e: Error) => /12 bulan/.test(e.message));
      await assert.rejects(anomali.list(k.id, { from: '2026-12-11', to: '2026-12-01' }), BadRequestException);
      await assert.rejects(anomali.markReviewed(k.id, pengurus.user.id, { kind: 'NGAWUR', refId: 'x' }), BadRequestException);
    });

    it('endpoint anomali dan monitoring hanya PENGURUS (guard)', () => {
      const guard = new KomunitasRoleGuard(new Reflector(), null as never);
      const kom = 'komunitas-x';
      const ctx = (handler: unknown, role: Role | null) =>
        ({
          getHandler: () => handler,
          getClass: () => KomunitasController,
          switchToHttp: () => ({
            getRequest: () => ({
              user: authUser('u', role ? [{ membershipId: 'm', komunitasId: kom, role }] : []),
              params: { komunitasId: kom },
              body: {}
            })
          })
        }) as never;
      const proto = KomunitasController.prototype;
      for (const h of [proto.anomalies, proto.reviewAnomaly, proto.unreviewAnomaly, proto.monitoring]) {
        assert.throws(() => guard.canActivate(ctx(h, 'PETUGAS')), ForbiddenException);
        assert.throws(() => guard.canActivate(ctx(h, 'ANGGOTA')), ForbiddenException);
        assert.throws(() => guard.canActivate(ctx(h, null)), ForbiddenException);
        assert.equal(guard.canActivate(ctx(h, 'PENGURUS')), true);
      }
    });
  });

  describe('G. Monitoring', () => {
    it('tabungan beredar (saldo terakhir ANGGOTA aktif), setoran vs penarikan per bulan, komposisi per jenis', async () => {
      const k = await makeKomunitas(prisma);
      const petugas = await member(k.id, 'PETUGAS');
      const a = await member(k.id, 'ANGGOTA');
      const b = await member(k.id, 'ANGGOTA');
      const gone = await member(k.id, 'ANGGOTA');
      await prisma.komunitasMembership.update({ where: { id: gone.m.id }, data: { status: 'INACTIVE' } });
      const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1000, createdAt: old() });
      await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: a.m.id,
        status: 'VERIFIED',
        weighedAt: new Date(),
        lines: [{ catalogItemId: item.id, qty: 10, unitPrice: 1000 }]
      });
      await makeDepositWithLines(prisma, {
        komunitasId: k.id,
        petugasMembershipId: petugas.m.id,
        anggotaMembershipId: a.m.id,
        status: 'SUBMITTED',
        weighedAt: new Date(),
        lines: [{ catalogItemId: item.id, qty: 99, unitPrice: 1000 }]
      });
      const led = (membershipId: string, type: 'SETORAN' | 'PENARIKAN', amount: number, balanceAfter: number) =>
        prisma.savingsLedgerEntry.create({ data: { membershipId, type, amount, balanceAfter } });
      await led(a.m.id, 'SETORAN', 10_000, 10_000);
      await led(a.m.id, 'PENARIKAN', -4_000, 6_000);
      await led(b.m.id, 'SETORAN', 2_500, 2_500);
      await led(gone.m.id, 'SETORAN', 777, 777); // anggota nonaktif tidak dihitung
      const res = await monitoring.get(k.id, {});
      assert.equal(res.tabunganBeredar.jumlah, 8_500);
      assert.equal(res.tabunganBeredar.anggotaBersaldo, 2);
      const bulanIni = res.perBulan[res.perBulan.length - 1];
      assert.equal(bulanIni.bulan, todayWib().slice(0, 7));
      assert.equal(bulanIni.setoran.nilai, 10_000); // hanya terverifikasi
      assert.equal(bulanIni.setoran.kg, 10);
      assert.equal(bulanIni.penarikan.nilai, 4_000);
      assert.equal(bulanIni.penarikan.jumlah, 1);
      assert.equal(res.komposisi.length, 1);
      assert.equal(res.komposisi[0].kg, 10);
      assert.equal(res.komposisi[0].porsiBerat, 100);
      assert.equal(res.total.penarikanNilai, 4_000);
      await assert.rejects(monitoring.get(k.id, { from: '2025-01-01', to: '2026-12-11' }), (e: Error) => /12 bulan/.test(e.message));
      await assert.rejects(monitoring.get('tidak-ada', {}), NotFoundException);
    });
  });

  describe('H. Jejak audit Pengurus', () => {
    it('admin pusat tampil "Admin pusat"/ADMIN tanpa id; anggota tampil nama + peran; diff ikut terredaksi', async () => {
      const k = await makeKomunitas(prisma);
      const pengurus = await member(k.id, 'PENGURUS');
      const admin = await makeUser(prisma);
      await prisma.globalRoleAssignment.create({ data: { userId: admin.id, role: 'REGIONAL_ADMIN', regionScope: 'Uji' } });
      const adminMember = await member(k.id, 'PENGURUS');
      await prisma.globalRoleAssignment.create({ data: { userId: adminMember.user.id, role: 'REGIONAL_ADMIN', regionScope: 'Uji' } });
      const log = (actorId: string, action: string, diff: object = {}) =>
        prisma.auditLog.create({ data: { actorId, action, entityType: 'Komunitas', entityId: k.id, komunitasId: k.id, diff } });
      await log(admin.id, 'UJI_ADMIN', { setelan: { from: 1, to: 2 }, sandi: 'rahasia' });
      await log(pengurus.user.id, 'UJI_PENGURUS', { a: { from: 'x', to: 'y' } });
      await log(adminMember.user.id, 'UJI_ADMIN_ANGGOTA');
      const res = await audit.listForKomunitas(k.id, { pageSize: 50 } as never);
      const by = (action: string) => res.items.find((i) => i.action === action)!;
      assert.deepEqual(by('UJI_ADMIN').actor, { id: null, name: 'Admin pusat' });
      assert.equal(by('UJI_ADMIN').actorRole, 'ADMIN');
      assert.deepEqual((by('UJI_ADMIN').diff as Record<string, unknown>).setelan, { from: 1, to: 2 });
      assert.equal((by('UJI_ADMIN').diff as Record<string, unknown>).sandi, '[DISEMBUNYIKAN]');
      assert.equal(JSON.stringify(by('UJI_ADMIN')).includes(admin.name), false);
      assert.equal(JSON.stringify(by('UJI_ADMIN')).includes(admin.id), false);
      assert.deepEqual(by('UJI_PENGURUS').actor, { id: pengurus.user.id, name: pengurus.user.name });
      assert.equal(by('UJI_PENGURUS').actorRole, 'PENGURUS');
      assert.deepEqual((by('UJI_PENGURUS').diff as Record<string, unknown>).a, { from: 'x', to: 'y' });
      assert.equal(by('UJI_ADMIN_ANGGOTA').actor?.name, adminMember.user.name); // admin yang juga anggota aktif tetap bernama
      assert.equal(by('UJI_ADMIN_ANGGOTA').actorRole, 'PENGURUS');
      // pencarian nama tidak boleh membocorkan nama asli admin pusat
      const probe = await audit.listForKomunitas(k.id, { search: admin.name, pageSize: 50 } as never);
      assert.equal(probe.items.length, 0);
      const probeMember = await audit.listForKomunitas(k.id, { search: pengurus.user.name, pageSize: 50 } as never);
      assert.equal(probeMember.items.length, 1);
    });
  });

  describe('I. Daftar anggota', () => {
    it('baris ANGGOTA memuat balance dan points (satu agregat), non-ANGGOTA null', async () => {
      const k = await makeKomunitas(prisma);
      await member(k.id, 'PENGURUS');
      const a = await member(k.id, 'ANGGOTA');
      const b = await member(k.id, 'ANGGOTA');
      await prisma.savingsLedgerEntry.create({ data: { membershipId: a.m.id, type: 'SETORAN', amount: 5000, balanceAfter: 5000 } });
      await prisma.savingsLedgerEntry.create({ data: { membershipId: a.m.id, type: 'PENARIKAN', amount: -2000, balanceAfter: 3000 } });
      await prisma.pointsLedgerEntry.create({
        data: { membershipId: a.m.id, type: 'EARN', points: 9, balanceAfter: 9, description: 'uji', createdAt: new Date(Date.now() - 1000) }
      });
      await prisma.pointsLedgerEntry.create({
        data: { membershipId: a.m.id, type: 'EARN', points: 3, balanceAfter: 12, description: 'uji 2' }
      });
      const res = await service.listMembers(k.id);
      const row = (id: string) => res.items.find((i) => i.id === id)!;
      assert.equal(row(a.m.id).balance, 3000);
      assert.equal(row(a.m.id).points, 12);
      assert.equal(row(b.m.id).balance, 0);
      assert.equal(row(b.m.id).points, 0);
      const staf = res.items.find((i) => i.role === 'PENGURUS')!;
      assert.equal(staf.balance, null);
      assert.equal(staf.points, null);
    });
  });
});
