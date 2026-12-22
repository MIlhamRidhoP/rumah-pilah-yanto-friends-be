/**
 * Tes modul Penjualan (keputusan pemilik 12 Des, section 21). Berjalan di rumahpilah_test; butuh migrasi 20261212110000_penjualan.
 * Jalankan lewat pembungkus uji: DATABASE_URL=<db uji> pnpm run test:penjualan
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ConflictException, ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import type { PrismaService } from '../prisma/prisma.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeDepositWithLines,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';
import { CancelSaleDto, CreateSaleDto } from './dto/sales.dto';
import { SalesController } from './sales.controller';
import { SalesService, wibDateKey } from './sales.service';

let prisma: PrismaService;
let service: SalesService;
let guard: KomunitasRoleGuard;
const komunitasIds: string[] = [];
const adminUserIds: string[] = [];

async function actor(komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') {
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}

/** Komunitas dengan Pengurus/Petugas/Anggota dan dua jenis (Kardus, Kertas), tiap jenis punya setoran VERIFIED. */
async function world(kardusKg = 100, kertasKg = 50) {
  const k = await makeKomunitas(prisma, 12);
  komunitasIds.push(k.id);
  const pengurus = await actor(k.id, 'PENGURUS');
  const petugas = await actor(k.id, 'PETUGAS');
  const anggota = await actor(k.id, 'ANGGOTA');
  const kardus = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 1500 });
  const kertas = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: null });
  await makeDepositWithLines(prisma, {
    komunitasId: k.id,
    petugasMembershipId: petugas.m.id,
    anggotaMembershipId: anggota.m.id,
    status: 'VERIFIED',
    lines: [
      { catalogItemId: kardus.id, qty: kardusKg, unitPrice: 1500 },
      { catalogItemId: kertas.id, qty: kertasKg, unitPrice: 900 }
    ]
  });
  return { k, pengurus, petugas, anggota, kardus, kertas };
}

const today = () => wibDateKey(new Date());
type W = Awaited<ReturnType<typeof world>>;
const input = (w: W, lines: { itemId: string; quantityKg: number; pricePerKg: number }[], extra: Record<string, unknown> = {}) => ({
  channel: 'BANK_SAMPAH_INDUK' as const,
  buyerName: 'Bank Sampah Induk Bandung',
  soldAt: today(),
  lines,
  ...extra
});

async function stockOf(w: W, itemId: string): Promise<number> {
  const s = await service.stock(w.k.id);
  return s.items.find((i) => i.itemId === itemId)?.stokKg ?? 0;
}

async function guardPass(handler: keyof SalesController, user: unknown, komunitasId: string): Promise<boolean> {
  const ctx = {
    getHandler: () => SalesController.prototype[handler],
    getClass: () => SalesController,
    switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId }, body: {} }) })
  } as unknown as ExecutionContext;
  return Promise.resolve().then(() => guard.canActivate(ctx));
}

describe('Penjualan', () => {
  before(async () => {
    prisma = await createTestPrisma();
    service = new SalesService(prisma);
    guard = new KomunitasRoleGuard(new Reflector(), prisma);
  });
  after(async () => {
    if (komunitasIds.length > 0) {
      await prisma.auditLog.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
      await prisma.sale.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    }
    await prisma.globalRoleAssignment.deleteMany({ where: { userId: { in: adminUserIds } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('izin_per_peran: catat dan batal hanya Pengurus, Petugas boleh GET, Anggota ditolak, admin wilayah kosong ditolak', async () => {
    const w = await world();
    for (const h of ['create', 'cancel'] as const) {
      assert.equal(await guardPass(h, w.pengurus.auth, w.k.id), true, `Pengurus ${h}`);
      await assert.rejects(guardPass(h, w.petugas.auth, w.k.id), ForbiddenException, `Petugas ${h}`);
      await assert.rejects(guardPass(h, w.anggota.auth, w.k.id), ForbiddenException, `Anggota ${h}`);
    }
    for (const h of ['stock', 'buyers', 'list', 'detail'] as const) {
      assert.equal(await guardPass(h, w.pengurus.auth, w.k.id), true, `Pengurus ${h}`);
      assert.equal(await guardPass(h, w.petugas.auth, w.k.id), true, `Petugas ${h}`);
      await assert.rejects(guardPass(h, w.anggota.auth, w.k.id), ForbiddenException, `Anggota ${h}`);
    }
    // Pengurus komunitas lain ditolak.
    const other = await world();
    await assert.rejects(guardPass('create', other.pengurus.auth, w.k.id), ForbiddenException);
    // Pagar wilayah yang ada: Admin Wilayah tanpa wilayah ditolak; wilayah lain ditolak; wilayah sama lolos (komunitas uji berkecamatan 'Uji').
    const mkAdmin = async (regionScope: string | null) => {
      const u = await makeUser(prisma);
      adminUserIds.push(u.id);
      await prisma.globalRoleAssignment.create({ data: { userId: u.id, role: 'REGIONAL_ADMIN', regionScope } });
      return authUser(u.id, [], 'REGIONAL_ADMIN');
    };
    await assert.rejects(guardPass('create', await mkAdmin(null), w.k.id), ForbiddenException);
    await assert.rejects(guardPass('create', await mkAdmin('Kecamatan Lain'), w.k.id), ForbiddenException);
    assert.equal(await guardPass('create', await mkAdmin('Uji'), w.k.id), true);
  });

  it('kunci_idempoten: kirim ulang dan bersamaan satu penjualan, isi berbeda 409 berkode, batal 409', async () => {
    const w = await world(10, 10);
    const kunci = `uji-${w.k.id}`.slice(0, 64);
    const baris = [{ itemId: w.kardus.id, quantityKg: 8, pricePerKg: 1500 }];
    const isi = input(w, baris, { clientRequestId: kunci });
    // 8 dari 10 kg: tanpa kunci, kiriman kedua akan ditolak "melebihi stok".
    const hasil = await Promise.all([1, 2, 3].map(() => service.create(w.k.id, isi, w.pengurus.auth)));
    hasil.push(await service.create(w.k.id, isi, w.pengurus.auth));
    assert.equal(new Set(hasil.map((h) => h.id)).size, 1);
    assert.equal(await stockOf(w, w.kardus.id), 2);
    assert.equal(await prisma.auditLog.count({ where: { komunitasId: w.k.id, action: 'SALE_CREATED' } }), 1);

    const beda = input(w, [{ ...baris[0], quantityKg: 7 }], { clientRequestId: kunci });
    await assert.rejects(service.create(w.k.id, beda, w.pengurus.auth), (e: unknown) => {
      const data = ((e as ConflictException).getResponse() as { data?: { code?: string; saleId?: string } }).data;
      return e instanceof ConflictException && data?.code === 'PENJUALAN_SUDAH_TERCATAT' && data.saleId === hasil[0].id;
    });
    assert.equal(await stockOf(w, w.kardus.id), 2);

    await prisma.sale.update({ where: { id: hasil[0].id }, data: { status: 'CANCELLED' } });
    await assert.rejects(service.create(w.k.id, isi, w.pengurus.auth), /sudah dibatalkan/);
  });

  it('stok_dihitung_dari_VERIFIED_saja_dan_dikurangi_penjualan_ACTIVE', async () => {
    const w = await world(100, 50);
    // SUBMITTED, REJECTED, dan setoran terhapus tidak dihitung; baris INPUT tidak dihitung.
    for (const status of ['SUBMITTED', 'REJECTED'] as const) {
      await makeDepositWithLines(prisma, {
        komunitasId: w.k.id,
        petugasMembershipId: w.petugas.m.id,
        anggotaMembershipId: w.anggota.m.id,
        status: status as 'SUBMITTED',
        lines: [{ catalogItemId: w.kardus.id, qty: 40, unitPrice: 1500 }]
      });
    }
    const gone = await makeDepositWithLines(prisma, {
      komunitasId: w.k.id,
      petugasMembershipId: w.petugas.m.id,
      anggotaMembershipId: w.anggota.m.id,
      status: 'VERIFIED',
      lines: [{ catalogItemId: w.kardus.id, qty: 30, unitPrice: 1500 }]
    });
    await prisma.wasteTransaction.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    await makeDepositWithLines(prisma, {
      komunitasId: w.k.id,
      petugasMembershipId: w.petugas.m.id,
      anggotaMembershipId: w.anggota.m.id,
      status: 'VERIFIED',
      lines: [{ catalogItemId: w.kardus.id, qty: 20, unitPrice: 0, direction: 'INPUT' }]
    });
    // Setoran VERIFIED komunitas lain tidak ikut.
    await world(500, 500);

    let s = await service.stock(w.k.id);
    assert.equal(s.items.find((i) => i.itemId === w.kardus.id)?.stokKg, 100);
    assert.equal(s.items.find((i) => i.itemId === w.kertas.id)?.stokKg, 50);
    assert.equal(s.totalKg, 150);
    const kardusRow = s.items.find((i) => i.itemId === w.kardus.id)!;
    assert.equal(kardusRow.sku, w.kardus.sku);
    assert.equal(kardusRow.name, w.kardus.name);
    assert.equal(kardusRow.hargaKatalogPerKg, 1500);
    assert.equal(s.items.find((i) => i.itemId === w.kertas.id)?.hargaKatalogPerKg, null);

    await service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: 60.5, pricePerKg: 1700 }]), w.pengurus.auth);
    s = await service.stock(w.k.id);
    assert.equal(s.items.find((i) => i.itemId === w.kardus.id)?.stokKg, 39.5);
    assert.equal(s.totalKg, 89.5);
  });

  it('catat_hitung_nilai_di_server_dan_catat_audit', async () => {
    const w = await world();
    const sale = await service.create(
      w.k.id,
      input(
        w,
        [
          { itemId: w.kardus.id, quantityKg: 60, pricePerKg: 1700 },
          { itemId: w.kertas.id, quantityKg: 12.34, pricePerKg: 4900.5 }
        ],
        { buyerName: '  Pak Asep  ', note: ' diangkut sore ' }
      ),
      w.pengurus.auth
    );
    assert.equal(sale.status, 'ACTIVE');
    assert.equal(sale.buyerName, 'Pak Asep');
    assert.equal(sale.note, 'diangkut sore');
    assert.equal(sale.soldAt, today());
    const kardus = sale.lines.find((l) => l.itemId === w.kardus.id)!;
    const kertas = sale.lines.find((l) => l.itemId === w.kertas.id)!;
    assert.equal(kardus.value, 102000);
    assert.equal(kertas.value, Math.round(12.34 * 4900.5)); // 60.472,17 dibulatkan ke rupiah
    assert.equal(sale.totalValue, 102000 + kertas.value);
    assert.equal(sale.totalKg, 72.34);
    assert.equal(sale.createdBy.id, w.pengurus.user.id);
    assert.equal(sale.createdBy.role, 'PENGURUS');
    assert.equal(kardus.sku, w.kardus.sku);
    const audit = await prisma.auditLog.findMany({ where: { entityType: 'Sale', entityId: sale.id } });
    assert.deepEqual(
      audit.map((a) => a.action),
      ['SALE_CREATED']
    );
    assert.equal(audit[0].komunitasId, w.k.id);
    assert.equal(audit[0].actorId, w.pengurus.user.id);
    // Saldo anggota/ledger tidak tersentuh.
    assert.equal(await prisma.savingsLedgerEntry.count({ where: { membershipId: w.anggota.m.id } }), 0);
    assert.equal(await prisma.pointsLedgerEntry.count({ where: { membershipId: w.anggota.m.id } }), 0);
  });

  it('melebihi_stok_ditolak_400_dengan_pesan_jenis_dan_sisa', async () => {
    const w = await world(100, 50);
    await assert.rejects(
      service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: 110, pricePerKg: 1700 }]), w.pengurus.auth),
      (e: unknown) => {
        assert.ok(e instanceof BadRequestException);
        const msg = String((e as BadRequestException).message);
        assert.match(msg, new RegExp(w.kardus.name));
        assert.match(msg, /sisa stok 100,00 kg/);
        assert.match(msg, /110,00 kg/);
        return true;
      }
    );
    // Satu baris sah + satu baris lebih: seluruhnya ditolak, tidak ada yang tersimpan.
    await assert.rejects(
      service.create(
        w.k.id,
        input(w, [
          { itemId: w.kardus.id, quantityKg: 10, pricePerKg: 1700 },
          { itemId: w.kertas.id, quantityKg: 50.01, pricePerKg: 1 }
        ]),
        w.pengurus.auth
      ),
      BadRequestException
    );
    assert.equal(await prisma.sale.count({ where: { komunitasId: w.k.id } }), 0);
    assert.equal(await stockOf(w, w.kardus.id), 100);
    // Tepat sama dengan stok boleh.
    await service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: 100, pricePerKg: 1 }]), w.pengurus.auth);
    assert.equal(await stockOf(w, w.kardus.id), 0);
  });

  it('jenis_tanpa_stok_atau_tak_dikenal_dan_validasi_masukan_ditolak', async () => {
    const w = await world();
    const none = await makeCatalogItem(prisma, { komunitasId: w.k.id, currentPrice: 100 });
    await assert.rejects(
      service.create(w.k.id, input(w, [{ itemId: none.id, quantityKg: 1, pricePerKg: 1 }]), w.pengurus.auth),
      BadRequestException
    );
    await assert.rejects(
      service.create(w.k.id, input(w, [{ itemId: 'tidak-ada', quantityKg: 1, pricePerKg: 1 }]), w.pengurus.auth),
      BadRequestException
    );
    // Jenis dobel, tanggal depan, tanggal terlalu lama.
    await assert.rejects(
      service.create(
        w.k.id,
        input(w, [
          { itemId: w.kardus.id, quantityKg: 1, pricePerKg: 1 },
          { itemId: w.kardus.id, quantityKg: 1, pricePerKg: 1 }
        ]),
        w.pengurus.auth
      ),
      BadRequestException
    );
    const lines = [{ itemId: w.kardus.id, quantityKg: 1, pricePerKg: 1 }];
    await assert.rejects(service.create(w.k.id, input(w, lines, { soldAt: '2999-01-01' }), w.pengurus.auth), BadRequestException);
    await assert.rejects(service.create(w.k.id, input(w, lines, { soldAt: '2000-01-01' }), w.pengurus.auth), BadRequestException);

    // DTO: berat > 0 dan <= 2 desimal, harga >= 0, nama pembeli 1..120, channel enum, minimal satu baris.
    const bad = async (patch: Record<string, unknown>) =>
      (await validate(plainToInstance(CreateSaleDto, { ...input(w, lines), ...patch }))).length;
    assert.equal(await bad({}), 0);
    assert.ok((await bad({ lines: [{ itemId: 'x', quantityKg: 0, pricePerKg: 1 }] })) > 0);
    assert.ok((await bad({ lines: [{ itemId: 'x', quantityKg: -1, pricePerKg: 1 }] })) > 0);
    assert.ok((await bad({ lines: [{ itemId: 'x', quantityKg: 1.234, pricePerKg: 1 }] })) > 0);
    assert.ok((await bad({ lines: [{ itemId: 'x', quantityKg: 1, pricePerKg: -1 }] })) > 0);
    assert.equal(await bad({ lines: [{ itemId: 'x', quantityKg: 1, pricePerKg: 0 }] }), 0);
    assert.ok((await bad({ lines: [] })) > 0);
    assert.ok((await bad({ buyerName: '   ' })) > 0);
    assert.ok((await bad({ buyerName: 'a'.repeat(121) })) > 0);
    assert.equal(await bad({ buyerName: 'a'.repeat(120) }), 0);
    assert.ok((await bad({ channel: 'LAIN' })) > 0);
    assert.ok((await bad({ soldAt: '18-11-2026' })) > 0);
  });

  it('balapan_dua_penjualan_paralel_hanya_satu_lolos_dan_stok_tidak_minus', async () => {
    for (let round = 0; round < 3; round++) {
      const w = await world(100, 10);
      const make = () => service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: 60, pricePerKg: 1000 }]), w.pengurus.auth);
      const results = await Promise.allSettled([make(), make(), make()]);
      const ok = results.filter((r) => r.status === 'fulfilled');
      const fail = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      assert.equal(ok.length, 1, `putaran ${round}: tepat satu lolos`);
      assert.equal(fail.length, 2);
      for (const f of fail) assert.ok(f.reason instanceof BadRequestException);
      assert.equal(await stockOf(w, w.kardus.id), 40);
      assert.equal(await prisma.sale.count({ where: { komunitasId: w.k.id, status: 'ACTIVE' } }), 1);
    }
  });

  it('batal_mengembalikan_stok_menyimpan_alasan_dan_audit_lalu_tidak_bisa_dua_kali', async () => {
    const w = await world(100, 50);
    const sale = await service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: 70, pricePerKg: 1000 }]), w.pengurus.auth);
    assert.equal(await stockOf(w, w.kardus.id), 30);
    await assert.rejects(service.cancel(w.k.id, sale.id, 'abc', w.pengurus.auth), BadRequestException);
    await assert.rejects(service.cancel(w.k.id, sale.id, 'x'.repeat(301), w.pengurus.auth), BadRequestException);
    assert.ok((await validate(plainToInstance(CancelSaleDto, { reason: 'abc' }))).length > 0);
    assert.equal((await validate(plainToInstance(CancelSaleDto, { reason: 'Salah catat' }))).length, 0);

    const cancelled = await service.cancel(w.k.id, sale.id, '  Pembeli membatalkan  ', w.pengurus.auth);
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(cancelled.cancelReason, 'Pembeli membatalkan');
    assert.equal(cancelled.cancelledBy?.id, w.pengurus.user.id);
    assert.ok(cancelled.cancelledAt);
    assert.equal(await stockOf(w, w.kardus.id), 100);
    const actions = (
      await prisma.auditLog.findMany({ where: { entityType: 'Sale', entityId: sale.id }, orderBy: { createdAt: 'asc' } })
    ).map((a) => a.action);
    assert.deepEqual(actions, ['SALE_CREATED', 'SALE_CANCELLED']);
    await assert.rejects(service.cancel(w.k.id, sale.id, 'Batal lagi', w.pengurus.auth), BadRequestException);
    // Setelah batal, stok boleh dijual lagi.
    await service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: 100, pricePerKg: 1 }]), w.pengurus.auth);
    assert.equal(await stockOf(w, w.kardus.id), 0);
  });

  it('batal_dibatasi_pengurusCorrectionLimitDays_sejak_createdAt', async () => {
    const w = await world();
    await prisma.komunitas.update({ where: { id: w.k.id }, data: { pengurusCorrectionLimitDays: 30 } });
    const mk = () => service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: 1, pricePerKg: 1 }]), w.pengurus.auth);
    const old = await mk();
    const recent = await mk();
    const day = 24 * 3_600_000;
    await prisma.sale.update({ where: { id: old.id }, data: { createdAt: new Date(Date.now() - 31 * day) } });
    await prisma.sale.update({ where: { id: recent.id }, data: { createdAt: new Date(Date.now() - 29 * day) } });
    await assert.rejects(service.cancel(w.k.id, old.id, 'Terlambat batal', w.pengurus.auth), ForbiddenException);
    assert.equal((await service.detail(w.k.id, old.id)).status, 'ACTIVE');
    assert.equal((await service.cancel(w.k.id, recent.id, 'Masih dalam batas', w.pengurus.auth)).status, 'CANCELLED');
    // Admin global tanpa batas hari.
    const admin = await makeUser(prisma);
    const done = await service.cancel(w.k.id, old.id, 'Admin membatalkan', authUser(admin.id, [], 'SUPER_ADMIN'));
    assert.equal(done.status, 'CANCELLED');
  });

  it('komunitas_ditangguhkan_menolak_catat_dan_batal_tetapi_boleh_baca', async () => {
    const w = await world();
    const sale = await service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: 5, pricePerKg: 1 }]), w.pengurus.auth);
    await prisma.komunitas.update({ where: { id: w.k.id }, data: { suspendedAt: new Date() } });
    const lines = [{ itemId: w.kardus.id, quantityKg: 1, pricePerKg: 1 }];
    await assert.rejects(
      service.create(w.k.id, input(w, lines), w.pengurus.auth),
      (e: unknown) => (e as { getStatus(): number }).getStatus() === 423
    );
    await assert.rejects(
      service.cancel(w.k.id, sale.id, 'Coba batal', w.pengurus.auth),
      (e: unknown) => (e as { getStatus(): number }).getStatus() === 423
    );
    assert.equal((await service.list(w.k.id, {})).total, 1);
    assert.equal((await service.stock(w.k.id)).items.length, 2);
    await prisma.komunitas.update({ where: { id: w.k.id }, data: { suspendedAt: null } });
  });

  it('daftar_filter_status_channel_tanggal_halaman_dan_ringkasan_bulan_ini', async () => {
    const w = await world(1000, 1000);
    const mk = (extra: Record<string, unknown>, kg = 10, price = 1000) =>
      service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: kg, pricePerKg: price }], extra), w.pengurus.auth);
    const a = await mk({ channel: 'BANK_SAMPAH_INDUK' }, 10, 1000); // hari ini, 10.000
    const b = await mk({ channel: 'PENGEPUL', buyerName: 'Pengepul A' }, 20, 500); // hari ini, 10.000
    const c = await mk({ channel: 'PENGEPUL', buyerName: 'Pengepul B' }, 5, 1000); // akan dibatalkan
    // Tanggal 400 hari lalu tidak boleh (> 1 tahun); pakai 40 hari lalu.
    const d40 = new Date(Date.parse(`${today()}T00:00:00Z`) - 40 * 86400000).toISOString().slice(0, 10);
    const old = await mk({ soldAt: d40 }, 7, 100);
    await service.cancel(w.k.id, c.id, 'Salah input', w.pengurus.auth);

    const all = await service.list(w.k.id, {});
    assert.equal(all.total, 4);
    assert.equal(all.items[all.items.length - 1].id, old.id, 'tanggal terlama paling bawah');
    assert.equal((await service.list(w.k.id, { status: 'CANCELLED' })).items.map((i) => i.id).join(), c.id);
    assert.deepEqual((await service.list(w.k.id, { channel: 'PENGEPUL' })).items.map((i) => i.id).sort(), [b.id, c.id].sort());
    assert.equal((await service.list(w.k.id, { from: d40, to: d40 })).items[0].id, old.id);
    const p1 = await service.list(w.k.id, { page: 1, pageSize: 3 });
    const p2 = await service.list(w.k.id, { page: 2, pageSize: 3 });
    assert.equal(p1.items.length, 3);
    assert.equal(p2.items.length, 1);
    assert.equal(p1.total, 4);
    await assert.rejects(service.list(w.k.id, { from: '2026-12-31', to: '2026-01-01' }), BadRequestException);

    // Ringkasan: hanya ACTIVE bulan berjalan; tidak terpengaruh filter daftar. (Bila hari ini awal bulan, penjualan 40 hari lalu di luar bulan.)
    const month = today().slice(0, 7);
    const inMonth = [a, b, ...(d40.startsWith(month) ? [old] : [])];
    const filtered = await service.list(w.k.id, { status: 'CANCELLED' });
    assert.equal(filtered.summary.month, month);
    assert.equal(filtered.summary.count, inMonth.length);
    assert.equal(
      filtered.summary.totalKg,
      inMonth.reduce((s, x) => s + x.totalKg, 0)
    );
    assert.equal(
      filtered.summary.totalValue,
      inMonth.reduce((s, x) => s + x.totalValue, 0)
    );
    assert.equal(all.summary.count, inMonth.length);
  });

  it('detail_hanya_milik_komunitas_itu_dan_404_bila_tidak_ada', async () => {
    const w = await world();
    const other = await world();
    const sale = await service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: 2, pricePerKg: 10 }]), w.pengurus.auth);
    assert.equal((await service.detail(w.k.id, sale.id)).id, sale.id);
    await assert.rejects(service.detail(other.k.id, sale.id), /tidak ditemukan/);
    await assert.rejects(service.cancel(other.k.id, sale.id, 'Bukan punya saya', other.pengurus.auth), /tidak ditemukan/);
  });

  it('pembeli_saran_unik_tanpa_beda_huruf_terbaru_dulu_maks_10_per_jalur', async () => {
    const w = await world(1000, 10);
    const mk = (channel: 'BANK_SAMPAH_INDUK' | 'PENGEPUL', buyerName: string) =>
      service.create(w.k.id, input(w, [{ itemId: w.kardus.id, quantityKg: 1, pricePerKg: 1 }], { channel, buyerName }), w.pengurus.auth);
    await mk('PENGEPUL', 'Pak Asep');
    await mk('BANK_SAMPAH_INDUK', 'Bank Induk Bandung');
    await mk('PENGEPUL', 'Bu Rini');
    await mk('PENGEPUL', 'pak asep'); // sama dengan 'Pak Asep' tanpa beda huruf; terbaru menang
    assert.deepEqual(await service.buyers(w.k.id, 'PENGEPUL'), ['pak asep', 'Bu Rini']);
    assert.deepEqual(await service.buyers(w.k.id, 'BANK_SAMPAH_INDUK'), ['Bank Induk Bandung']);
    assert.deepEqual(await service.buyers(w.k.id), ['pak asep', 'Bu Rini', 'Bank Induk Bandung']);
    for (let i = 0; i < 12; i++) await mk('PENGEPUL', `Pembeli ${i}`);
    const ten = await service.buyers(w.k.id, 'PENGEPUL');
    assert.equal(ten.length, 10);
    assert.equal(ten[0], 'Pembeli 11');
    // Komunitas lain tidak bocor.
    const other = await world();
    assert.deepEqual(await service.buyers(other.k.id), []);
  });
});
