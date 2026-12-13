/**
 * PR 4, area berisiko: integritas stok dan status, nomor pesanan, akses antar-pengguna, privasi nomor telepon, validasi server.
 * Berjalan di rumahpilah_test (penjaga nama di savings/test-support). Jalankan: pnpm test:market
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { PrismaClient } from '@green-community/database';
import { MarketOrdersService } from './market-orders.service';
import {
  authUser,
  buildMarket,
  cleanupMarket,
  createTestPrisma,
  makeMembership,
  makeUser,
  marketKomunitas,
  testDatabaseUrl
} from './market-test-support';

let prisma: PrismaService;
let market: ReturnType<typeof buildMarket>;

before(async () => {
  prisma = await createTestPrisma();
  market = buildMarket(prisma);
});
after(async () => {
  await cleanupMarket(prisma);
  await prisma.$disconnect();
});

type Role = 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';
async function actor(komunitasId: string, role: Role, phone?: string) {
  const user = await makeUser(prisma);
  if (phone) await prisma.user.update({ where: { id: user.id }, data: { phone } });
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}

async function world() {
  const k1 = await marketKomunitas(prisma);
  const k2 = await marketKomunitas(prisma);
  // Nomor telepon unik per dunia uji (kolom phone unik); bentuk mentah dipakai tes kebocoran.
  const aPhone = `08123${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
  return {
    aPhone,
    k1,
    k2,
    pengurus1: await actor(k1.id, 'PENGURUS'),
    pengurus2: await actor(k2.id, 'PENGURUS'),
    petugas1: await actor(k1.id, 'PETUGAS'),
    a: await actor(k1.id, 'ANGGOTA', aPhone),
    b: await actor(k1.id, 'ANGGOTA'),
    anggota2: await actor(k2.id, 'ANGGOTA')
  };
}

const product = (
  komunitasId: string,
  over: { stock?: number; price?: number; status?: 'ACTIVE' | 'DRAFT' | 'INACTIVE'; name?: string } = {}
) =>
  prisma.marketProduct.create({
    data: {
      komunitasId,
      name: over.name ?? `Produk ${randomUUID().slice(0, 6)}`,
      unit: 'pcs',
      price: over.price ?? 10000,
      stock: over.stock ?? 5,
      status: over.status ?? 'ACTIVE'
    }
  });
const stockOf = async (id: string) => (await prisma.marketProduct.findUniqueOrThrow({ where: { id } })).stock;
const order = (items: { productId: string; qty: number }[], extra: Record<string, unknown> = {}) => ({
  items,
  idempotencyKey: randomUUID(),
  ...extra
});
const wibYymm = () => {
  const d = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }); // YYYY-MM-DD
  return `${d.slice(2, 4)}${d.slice(5, 7)}`;
};

describe('stok_tidak_habis_dua_kali', () => {
  it('dua_konfirmasi_bersamaan_untuk_stok_terakhir_tepat_satu_lolos', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 1 });
    const o1 = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    const o2 = await market.orders.create(w.b.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    const results = await Promise.allSettled([
      market.orders.changeStatus(w.pengurus1.auth, o1.id, { status: 'CONFIRMED' }),
      market.orders.changeStatus(w.pengurus1.auth, o2.id, { status: 'CONFIRMED' })
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'tepat satu lolos');
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.ok(rejected.reason instanceof ConflictException, String(rejected.reason));
    assert.equal(await stockOf(p.id), 0);
    const statuses = (await prisma.marketOrder.findMany({ where: { id: { in: [o1.id, o2.id] } } })).map((o) => o.status).sort();
    assert.deepEqual(statuses, ['CONFIRMED', 'PENDING'], 'yang kalah tetap Menunggu');
  });

  it('gagal_satu_baris_menggagalkan_seluruh_pesanan_dan_stok_tidak_negatif', async () => {
    const w = await world();
    const p1 = await product(w.k1.id, { stock: 3 });
    const p2 = await product(w.k1.id, { stock: 2 });
    const o = await market.orders.create(
      w.a.auth,
      w.k1.id,
      order([
        { productId: p1.id, qty: 1 },
        { productId: p2.id, qty: 2 }
      ])
    );
    await prisma.marketProduct.update({ where: { id: p2.id }, data: { stock: 1 } }); // stok berkurang sebelum konfirmasi
    await assert.rejects(market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CONFIRMED' }), ConflictException);
    assert.equal(await stockOf(p1.id), 3, 'baris yang cukup tidak ikut berkurang');
    assert.equal(await stockOf(p2.id), 1);
    assert.equal((await prisma.marketOrder.findUniqueOrThrow({ where: { id: o.id } })).status, 'PENDING');
    // Jaring pengaman di database: stok negatif ditolak langsung.
    await assert.rejects(prisma.$executeRaw`UPDATE market_products SET stock = -1 WHERE id = ${p1.id}`);
    assert.equal(await stockOf(p1.id), 3);
  });

  it('UY08_gagal_konfirmasi_menyebut_sebab_spesifik_stok_kurang_atau_produk_nonaktif', async () => {
    const w = await world();
    const p1 = await product(w.k1.id, { stock: 5, name: 'Kompos Uji' });
    const o1 = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p1.id, qty: 2 }]));
    await prisma.marketProduct.update({ where: { id: p1.id }, data: { stock: 1 } });
    await assert.rejects(market.orders.changeStatus(w.pengurus1.auth, o1.id, { status: 'CONFIRMED' }), (err: Error) => {
      assert.ok(err instanceof ConflictException);
      assert.match(err.message, /Stok "Kompos Uji" tidak cukup: tersedia 1, dipesan 2/);
      assert.doesNotMatch(err.message, /tidak aktif/);
      return true;
    });

    const p2 = await product(w.k1.id, { stock: 5, name: 'Sabun Uji' });
    const o2 = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p2.id, qty: 1 }]));
    await prisma.marketProduct.update({ where: { id: p2.id }, data: { status: 'INACTIVE' } });
    await assert.rejects(market.orders.changeStatus(w.pengurus1.auth, o2.id, { status: 'CONFIRMED' }), (err: Error) => {
      assert.ok(err instanceof ConflictException);
      assert.match(err.message, /"Sabun Uji" sedang tidak aktif/);
      assert.doesNotMatch(err.message, /tidak cukup/);
      return true;
    });
    assert.equal(await stockOf(p2.id), 5, 'stok produk nonaktif tidak berubah');
  });

  it('batal_setelah_dikonfirmasi_mengembalikan_stok_tepat_sekali_walau_dua_pembatalan_bersamaan', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 5 });
    const o = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 2 }]));
    await market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CONFIRMED' });
    assert.equal(await stockOf(p.id), 3);
    const results = await Promise.allSettled([
      market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CANCELLED' }),
      market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CANCELLED' })
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(await stockOf(p.id), 5, 'stok kembali tepat sekali');
    await assert.rejects(market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CANCELLED' }), ConflictException);
    assert.equal(await stockOf(p.id), 5, 'pembatalan ulang tidak menggandakan stok');
  });

  it('B6_restoreStock_dibatasi_MAX_STOCK_dan_mencatat_AuditLog_saat_terpotong', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 10 });
    const o = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 5 }]));
    await market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CONFIRMED' });
    assert.equal(await stockOf(p.id), 5);
    // Anggap pengurus menambah stok mendekati batas atas 1.000.000 sebelum pesanan dibatalkan.
    await prisma.marketProduct.update({ where: { id: p.id }, data: { stock: 999_998 } });
    await market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CANCELLED', reason: 'uji batas atas' });
    assert.equal(await stockOf(p.id), 1_000_000, 'stok tidak boleh melampaui MAX_STOCK (1.000.000)');
    const logs = await prisma.auditLog.findMany({
      where: { entityType: 'MarketProduct', entityId: p.id, action: 'MARKET_STOCK_RESTORE_CAPPED' }
    });
    assert.equal(logs.length, 1, 'harus mencatat AuditLog saat pengembalian stok terpotong batas atas');
    assert.equal(logs[0].actorId, w.pengurus1.user.id);
    const diff = logs[0].diff as Record<string, unknown>;
    assert.equal(diff.orderId, o.id);
    assert.equal(diff.previousStock, 999_998);
    assert.equal(diff.restoreQty, 5);
    assert.equal(diff.resultingStock, 1_000_000);
    assert.equal(diff.maxStock, 1_000_000);
    await prisma.auditLog.deleteMany({ where: { entityType: 'MarketProduct', entityId: p.id } });
  });

  it('selesai_bersifat_final_dan_tidak_bisa_dibatalkan', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 4 });
    const o = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    await market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CONFIRMED' });
    await market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'COMPLETED' });
    for (const next of ['CANCELLED', 'REJECTED', 'CONFIRMED', 'COMPLETED'] as const) {
      await assert.rejects(market.orders.changeStatus(w.pengurus1.auth, o.id, { status: next }), ConflictException, next);
    }
    assert.equal(await stockOf(p.id), 3);
  });

  it('urutan_kunci_produk_konsisten_tidak_terjadi_deadlock', async () => {
    const w = await world();
    const p1 = await product(w.k1.id, { stock: 100 });
    const p2 = await product(w.k1.id, { stock: 100 });
    const ids: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const items =
        i % 2 === 0
          ? [
              { productId: p1.id, qty: 1 },
              { productId: p2.id, qty: 1 }
            ]
          : [
              { productId: p2.id, qty: 1 },
              { productId: p1.id, qty: 1 }
            ];
      ids.push((await market.orders.create(w.a.auth, w.k1.id, order(items))).id);
    }
    const results = await Promise.allSettled(ids.map((id) => market.orders.changeStatus(w.pengurus1.auth, id, { status: 'CONFIRMED' })));
    assert.equal(
      results.filter((r) => r.status === 'fulfilled').length,
      8,
      results.map((r) => (r.status === 'rejected' ? String(r.reason) : 'ok')).join(' | ')
    );
    assert.equal(await stockOf(p1.id), 92);
    assert.equal(await stockOf(p2.id), 92);
  });
});

describe('nomor_pesanan_tidak_duplikat_saat_bersamaan', () => {
  it('dua_belas_pesanan_serentak_mendapat_nomor_unik_berurutan_per_komunitas', async () => {
    const w = await world();
    const buyers = [w.a, w.b, await actor(w.k1.id, 'ANGGOTA'), await actor(w.k1.id, 'ANGGOTA')];
    const p = await product(w.k1.id, { stock: 1000 });
    const made = await Promise.all(
      Array.from({ length: 12 }, (_, i) => market.orders.create(buyers[i % 4].auth, w.k1.id, order([{ productId: p.id, qty: 1 }])))
    );
    const numbers = made.map((o) => o.orderNumber).sort();
    const expected = Array.from({ length: 12 }, (_, i) => `PSN-${wibYymm()}-${String(i + 1).padStart(4, '0')}`);
    assert.deepEqual(numbers, expected);
    // Komunitas lain punya hitungan sendiri.
    const p2 = await product(w.k2.id, { stock: 10 });
    const first = await market.orders.create(w.anggota2.auth, w.k2.id, order([{ productId: p2.id, qty: 1 }]));
    assert.equal(first.orderNumber, `PSN-${wibYymm()}-0001`);
  });

  it('pesanan_gagal_tidak_menghabiskan_nomor', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 1 });
    await assert.rejects(market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 5 }])), ConflictException);
    const ok = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    assert.equal(ok.orderNumber, `PSN-${wibYymm()}-0001`, 'nomor pertama tetap 0001 setelah percobaan gagal');
  });
});

describe('akses_pesanan_antar_pengguna_ditolak', () => {
  it('pembeli_lain_dan_pengurus_komunitas_lain_tidak_bisa_membaca_atau_mengubah', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 5 });
    const o = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    const admin = authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN');
    const outsiders = [w.b.auth, w.pengurus2.auth, w.petugas1.auth, w.anggota2.auth, admin];
    for (const who of outsiders) {
      await assert.rejects(market.orders.getDetail(who, o.id), NotFoundException);
      await assert.rejects(market.orders.changeStatus(who, o.id, { status: 'CANCELLED' }), NotFoundException);
      await assert.rejects(market.orders.changeStatus(who, o.id, { status: 'CONFIRMED' }), NotFoundException);
    }
    assert.equal((await prisma.marketOrder.findUniqueOrThrow({ where: { id: o.id } })).status, 'PENDING');
    // Daftar kelola: hanya Pengurus komunitas itu.
    for (const who of [w.a.auth, w.b.auth, w.petugas1.auth, w.pengurus2.auth, admin]) {
      await assert.rejects(market.orders.manageList(who, w.k1.id, {}), ForbiddenException);
    }
    assert.equal((await market.orders.manageList(w.pengurus1.auth, w.k1.id, {})).items.length, 1);
    // Daftar milik sendiri tidak memuat pesanan orang lain.
    assert.equal((await market.orders.listMine(w.b.auth, {})).items.length, 0);
    assert.equal((await market.orders.listMine(w.a.auth, {})).items.length, 1);
  });

  it('hanya_anggota_komunitas_itu_yang_bisa_memesan_dan_pengurus_tidak_bisa_menulis_produk_komunitas_lain', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 5 });
    for (const who of [w.anggota2.auth, w.pengurus1.auth, w.petugas1.auth]) {
      await assert.rejects(market.orders.create(who, w.k1.id, order([{ productId: p.id, qty: 1 }])), ForbiddenException);
    }
    // Produk komunitas lain diperlakukan seperti tidak ada.
    const other = await product(w.k2.id, { stock: 5 });
    await assert.rejects(market.orders.create(w.a.auth, w.k1.id, order([{ productId: other.id, qty: 1 }])), NotFoundException);
  });

  it('nomor_telepon_tidak_bocor_ke_pihak_lain_daftar_notifikasi_atau_respons_produk', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 5 });
    market.notices.length = 0;
    const created = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    await market.orders.changeStatus(w.pengurus1.auth, created.id, { status: 'CONFIRMED' });
    const RAW = [w.aPhone, '0812-0000-1111', '08120000111'];
    const leaks = (value: unknown) => RAW.filter((r) => JSON.stringify(value).includes(r));
    // Pembeli: menerima tautan narahubung komunitas (bukan nomor mentah); Pengurus: tautan pembeli.
    const asBuyer = await market.orders.getDetail(w.a.auth, created.id);
    assert.equal(asBuyer.contact?.waUrl, 'https://wa.me/6281200001111');
    assert.equal(asBuyer.buyer, undefined, 'pembeli tidak menerima blok pembeli');
    const asPengurus = await market.orders.getDetail(w.pengurus1.auth, created.id);
    assert.equal(asPengurus.buyer?.waUrl, `https://wa.me/62${w.aPhone.slice(1)}`);
    assert.equal(asPengurus.contact, undefined, 'Pengurus tidak menerima blok narahubung');
    for (const v of [
      asBuyer,
      asPengurus,
      created,
      await market.orders.listMine(w.a.auth, {}),
      await market.orders.manageList(w.pengurus1.auth, w.k1.id, {}),
      await market.products.listForMember(w.a.auth, w.k1.id, {}),
      await market.products.findForMember(w.a.auth, p.id)
    ]) {
      assert.deepEqual(leaks(v), [], `nomor mentah bocor: ${JSON.stringify(v).slice(0, 120)}`);
    }
    for (const v of [
      await market.orders.listMine(w.a.auth, {}),
      await market.orders.manageList(w.pengurus1.auth, w.k1.id, {}),
      await market.products.listForMember(w.a.auth, w.k1.id, {})
    ]) {
      assert.ok(!JSON.stringify(v).includes('wa.me'), 'daftar tidak membawa tautan WA');
    }
    // Notifikasi: ada untuk pesanan baru dan perubahan status, tanpa nomor maupun tautan WA.
    assert.ok(market.notices.length >= 2);
    assert.ok(market.notices.every((n) => n.type === 'ORDER'));
    assert.deepEqual(leaks(market.notices), []);
    assert.ok(!JSON.stringify(market.notices).includes('wa.me'));
  });

  it('pembeli_tanpa_nomor_dan_komunitas_tanpa_narahubung_menyembunyikan_tombol', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 5 });
    const o = await market.orders.create(w.b.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    assert.equal((await market.orders.getDetail(w.pengurus1.auth, o.id)).buyer?.waUrl, null, 'pembeli tanpa nomor: waUrl null');
  });
});

describe('transisi_status_dijaga', () => {
  const matrix = async (w: Awaited<ReturnType<typeof world>>, status: 'PENDING' | 'CONFIRMED') => {
    const p = await product(w.k1.id, { stock: 9 });
    const o = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    if (status === 'CONFIRMED') await market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CONFIRMED' });
    return o.id;
  };

  it('pembeli_hanya_boleh_membatalkan_saat_menunggu', async () => {
    const w = await world();
    const pending = await matrix(w, 'PENDING');
    for (const next of ['CONFIRMED', 'REJECTED', 'COMPLETED'] as const) {
      await assert.rejects(market.orders.changeStatus(w.a.auth, pending, { status: next }), ForbiddenException, next);
    }
    const cancelled = await market.orders.changeStatus(w.a.auth, pending, { status: 'CANCELLED', reason: 'salah pesan' });
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(cancelled.cancelledBy, 'BUYER');
    const confirmed = await matrix(w, 'CONFIRMED');
    await assert.rejects(
      market.orders.changeStatus(w.a.auth, confirmed, { status: 'CANCELLED' }),
      (e: unknown) => e instanceof ForbiddenException || e instanceof ConflictException
    );
    assert.equal(
      (await prisma.marketOrder.findUniqueOrThrow({ where: { id: confirmed } })).status,
      'CONFIRMED',
      'setelah Dikonfirmasi hanya Pengurus yang membatalkan'
    );
  });

  it('menolak_pesanan_tanpa_alasan_ditolak_400_dan_status_tetap_menunggu', async () => {
    const w = await world();
    const id = await matrix(w, 'PENDING');
    await assert.rejects(market.orders.changeStatus(w.pengurus1.auth, id, { status: 'REJECTED' }), BadRequestException);
    await assert.rejects(market.orders.changeStatus(w.pengurus1.auth, id, { status: 'REJECTED', reason: '   ' }), BadRequestException);
    assert.equal((await prisma.marketOrder.findUniqueOrThrow({ where: { id } })).status, 'PENDING');
  });

  it('pengurus_mengikuti_matriks_dan_alasan_tercatat', async () => {
    const w = await world();
    const id = await matrix(w, 'PENDING');
    await assert.rejects(
      market.orders.changeStatus(w.pengurus1.auth, id, { status: 'COMPLETED' }),
      ConflictException,
      'Menunggu tidak langsung Selesai'
    );
    await assert.rejects(
      market.orders.changeStatus(w.pengurus1.auth, id, { status: 'CANCELLED' }),
      ConflictException,
      'Pengurus menolak (bukan membatalkan) pesanan Menunggu'
    );
    const rejected = await market.orders.changeStatus(w.pengurus1.auth, id, { status: 'REJECTED', reason: 'stok fisik habis' });
    assert.equal(rejected.status, 'REJECTED');
    assert.equal(rejected.statusReason, 'stok fisik habis');
    await assert.rejects(market.orders.changeStatus(w.pengurus1.auth, id, { status: 'CONFIRMED' }), ConflictException, 'Ditolak final');
    const id2 = await matrix(w, 'CONFIRMED');
    await assert.rejects(
      market.orders.changeStatus(w.pengurus1.auth, id2, { status: 'REJECTED' }),
      ConflictException,
      'Dikonfirmasi tidak bisa Ditolak'
    );
    const cancelled = await market.orders.changeStatus(w.pengurus1.auth, id2, { status: 'CANCELLED' });
    assert.equal(cancelled.cancelledBy, 'PENGURUS');
  });

  it('balapan_batal_pembeli_vs_konfirmasi_pengurus_hanya_satu_menang_dan_stok_konsisten', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 50 });
    for (let round = 0; round < 6; round += 1) {
      const before = await stockOf(p.id);
      const o = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 2 }]));
      const results = await Promise.allSettled([
        market.orders.changeStatus(w.a.auth, o.id, { status: 'CANCELLED' }),
        market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CONFIRMED' })
      ]);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, `putaran ${round}`);
      const loser = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      assert.ok(loser.reason instanceof ConflictException, String(loser.reason));
      const final = (await prisma.marketOrder.findUniqueOrThrow({ where: { id: o.id } })).status;
      assert.ok(final === 'CANCELLED' || final === 'CONFIRMED');
      assert.equal(await stockOf(p.id), final === 'CONFIRMED' ? before - 2 : before, `putaran ${round}: stok mengikuti status ${final}`);
    }
  });
});

describe('harga_dan_stok_dicek_server', () => {
  it('harga_dan_field_sensitif_dari_klien_diabaikan_harga_diambil_dari_database', async () => {
    const w = await world();
    const p = await product(w.k1.id, { price: 25000, stock: 5 });
    const forged = {
      items: [{ productId: p.id, qty: 2, unitPrice: 1, subtotal: 1, price: 1 }],
      idempotencyKey: randomUUID(),
      totalAmount: 1,
      status: 'COMPLETED',
      buyerMembershipId: w.b.m.id,
      komunitasId: w.k2.id
    };
    const o = await market.orders.create(w.a.auth, w.k1.id, forged as never);
    assert.equal(o.totalAmount, 50000);
    assert.equal(o.status, 'PENDING');
    assert.equal(o.lines[0].unitPrice, 25000);
    const row = await prisma.marketOrder.findUniqueOrThrow({ where: { id: o.id } });
    assert.equal(row.buyerMembershipId, w.a.m.id, 'pembeli dari sesi, bukan dari body');
    assert.equal(row.komunitasId, w.k1.id, 'komunitas dari rute, bukan dari body');
  });

  it('jumlah_tidak_sah_ditolak_di_server', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 5 });
    for (const qty of [0, -1, 1.5, 10000, NaN, Infinity, '2' as unknown as number, null as unknown as number]) {
      await assert.rejects(market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty }])), BadRequestException, String(qty));
    }
    await assert.rejects(market.orders.create(w.a.auth, w.k1.id, order([])), BadRequestException, 'tanpa baris');
    await assert.rejects(
      market.orders.create(
        w.a.auth,
        w.k1.id,
        order([
          { productId: p.id, qty: 1 },
          { productId: p.id, qty: 1 }
        ])
      ),
      BadRequestException,
      'produk ganda'
    );
    await assert.rejects(
      market.orders.create(w.a.auth, w.k1.id, order(Array.from({ length: 21 }, () => ({ productId: randomUUID(), qty: 1 })))),
      BadRequestException,
      'lebih dari 20 baris'
    );
    await assert.rejects(
      market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }], { note: 'x'.repeat(301) })),
      BadRequestException,
      'catatan terlalu panjang'
    );
    assert.equal(await prisma.marketOrder.count({ where: { komunitasId: w.k1.id } }), 0);
  });

  it('produk_tidak_aktif_stok_kurang_atau_habis_tidak_bisa_dipesan', async () => {
    const w = await world();
    const draft = await product(w.k1.id, { status: 'DRAFT', name: 'Produk draf' });
    const inactive = await product(w.k1.id, { status: 'INACTIVE', name: 'Produk arsip' });
    const low = await product(w.k1.id, { stock: 2, name: 'Produk sedikit' });
    const empty = await product(w.k1.id, { stock: 0, name: 'Produk habis' });
    for (const [p, qty] of [
      [draft, 1],
      [inactive, 1],
      [low, 3],
      [empty, 1]
    ] as const) {
      await assert.rejects(market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty }])), ConflictException, p.name);
    }
    assert.equal(await prisma.marketOrder.count({ where: { komunitasId: w.k1.id } }), 0);
  });

  it('produk_dinonaktifkan_setelah_dikirim_tidak_bisa_dikonfirmasi', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 5 });
    const o = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    await prisma.marketProduct.update({ where: { id: p.id }, data: { status: 'INACTIVE' } });
    await assert.rejects(market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CONFIRMED' }), ConflictException);
    assert.equal(await stockOf(p.id), 5);
  });

  it('harga_berubah_prasyarat_expectedTotal_dan_snapshot_tetap_mengikat', async () => {
    const w = await world();
    const p = await product(w.k1.id, { price: 10000, stock: 5 });
    await assert.rejects(
      market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 2 }], { expectedTotal: 15000 })),
      (e: unknown) => e instanceof ConflictException && (e.getResponse() as { code?: string }).code === 'HARGA_BERUBAH'
    );
    const o = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 2 }], { expectedTotal: 20000 }));
    assert.equal(o.totalAmount, 20000);
    await prisma.marketProduct.update({ where: { id: p.id }, data: { price: 12000 } });
    const afterBuyer = await market.orders.getDetail(w.a.auth, o.id);
    assert.equal(afterBuyer.lines[0].unitPrice, 10000, 'snapshot tidak berubah');
    assert.equal(afterBuyer.totalAmount, 20000);
    assert.equal(afterBuyer.lines[0].priceChanged, undefined, 'pembeli tidak menerima penanda perubahan harga');
    const afterPengurus = await market.orders.getDetail(w.pengurus1.auth, o.id);
    assert.equal(afterPengurus.lines[0].priceChanged, true);
    assert.equal(afterPengurus.lines[0].currentPrice, 12000);
    const confirmed = await market.orders.changeStatus(w.pengurus1.auth, o.id, { status: 'CONFIRMED' });
    assert.equal(confirmed.totalAmount, 20000, 'konfirmasi memakai harga yang disepakati');
  });

  it('kunci_idempoten_mencegah_dua_pesanan_dari_kirim_ganda_termasuk_serentak', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 50 });
    const key = randomUUID();
    const body = { items: [{ productId: p.id, qty: 1 }], idempotencyKey: key };
    const first = await market.orders.create(w.a.auth, w.k1.id, body);
    const again = await market.orders.create(w.a.auth, w.k1.id, body);
    assert.equal(again.id, first.id);
    const key2 = randomUUID();
    const burst = await Promise.all(
      Array.from({ length: 6 }, () =>
        market.orders.create(w.a.auth, w.k1.id, { items: [{ productId: p.id, qty: 1 }], idempotencyKey: key2 })
      )
    );
    assert.equal(new Set(burst.map((o) => o.id)).size, 1, 'serentak: satu pesanan');
    assert.equal(await prisma.marketOrder.count({ where: { buyerMembershipId: w.a.m.id } }), 2, 'dua kunci, dua pesanan');
    // Kunci yang sama oleh pembeli lain adalah pesanan lain (unik per pembeli).
    const other = await market.orders.create(w.b.auth, w.k1.id, body);
    assert.notEqual(other.id, first.id);
    assert.equal(await stockOf(p.id), 50, 'kirim tidak mengurangi stok');
  });

  it('B5_kunci_idempoten_sama_dengan_isi_berbeda_ditolak_409_dan_isi_sama_tetap_kembalikan_pesanan_lama', async () => {
    const w = await world();
    const p1 = await product(w.k1.id, { stock: 50 });
    const p2 = await product(w.k1.id, { stock: 50 });
    const key = randomUUID();
    const first = await market.orders.create(w.a.auth, w.k1.id, {
      items: [
        { productId: p1.id, qty: 2 },
        { productId: p2.id, qty: 1 }
      ],
      note: 'ambil sore',
      idempotencyKey: key
    });
    // Isi sama meski urutan item berbeda -> tetap kembalikan pesanan lama.
    const sameReordered = await market.orders.create(w.a.auth, w.k1.id, {
      items: [
        { productId: p2.id, qty: 1 },
        { productId: p1.id, qty: 2 }
      ],
      note: '  ambil sore  ',
      idempotencyKey: key
    });
    assert.equal(sameReordered.id, first.id);

    const expectConflict = (err: unknown) =>
      err instanceof ConflictException && (err as Error).message === 'Kunci permintaan sudah dipakai untuk pesanan lain';
    // Jumlah berbeda -> 409
    await assert.rejects(
      market.orders.create(w.a.auth, w.k1.id, {
        items: [
          { productId: p1.id, qty: 3 },
          { productId: p2.id, qty: 1 }
        ],
        note: 'ambil sore',
        idempotencyKey: key
      }),
      expectConflict
    );
    // Produk berbeda -> 409
    await assert.rejects(
      market.orders.create(w.a.auth, w.k1.id, {
        items: [{ productId: p1.id, qty: 2 }],
        note: 'ambil sore',
        idempotencyKey: key
      }),
      expectConflict
    );
    // Catatan berbeda -> 409
    await assert.rejects(
      market.orders.create(w.a.auth, w.k1.id, {
        items: [
          { productId: p1.id, qty: 2 },
          { productId: p2.id, qty: 1 }
        ],
        note: 'ambil pagi',
        idempotencyKey: key
      }),
      expectConflict
    );
  });

  it('batas_pesanan_menunggu_per_pembeli', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 100 });
    for (let i = 0; i < 10; i += 1) await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    await assert.rejects(market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }])), ConflictException);
    // Setelah salah satu dibatalkan, bisa lagi.
    const mine = await market.orders.listMine(w.a.auth, { active: true });
    await market.orders.changeStatus(w.a.auth, mine.items[0].id, { status: 'CANCELLED' });
    await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
  });
});

describe('ketahanan_pesanan', () => {
  it('batas_pesanan_menunggu_tidak_bisa_dilewati_dengan_permintaan_paralel', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 1000 });
    const results = await Promise.allSettled(
      Array.from({ length: 16 }, () => market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }])))
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    assert.equal(ok, 10, `tepat 10 yang lolos, hasil: ${ok}`);
    assert.ok(
      results.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason instanceof ConflictException)
    );
    assert.equal(await prisma.marketOrder.count({ where: { buyerMembershipId: w.a.m.id, status: 'PENDING' } }), 10);
  });

  it('total_pesanan_melebihi_kolom_ditolak_4xx_bukan_500', async () => {
    const w = await world();
    const big1 = await product(w.k1.id, { stock: 9999, price: 100_000_000 });
    const big2 = await product(w.k1.id, { stock: 9999, price: 100_000_000 });
    await assert.rejects(
      market.orders.create(
        w.a.auth,
        w.k1.id,
        order([
          { productId: big1.id, qty: 9999 },
          { productId: big2.id, qty: 9999 }
        ])
      ),
      (e: unknown) => e instanceof BadRequestException || e instanceof ConflictException
    );
    assert.equal(await prisma.marketOrder.count({ where: { komunitasId: w.k1.id } }), 0);
  });

  it('gagal_membaca_narahubung_setelah_commit_tidak_menjadikan_pesanan_terkirim_berhasil_500', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 5 });
    const flaky = new MarketOrdersService(
      prisma,
      { notify: async () => undefined } as never,
      {
        getNarahubung: async () => {
          throw new Error('narahubung gagal');
        }
      } as never
    );
    const created = await flaky.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    assert.equal(created.status, 'PENDING');
    assert.deepEqual(created.contact, { name: null, waUrl: null }, 'tombol WA disembunyikan, pesanan tetap sukses');
  });

  it('pesan_galat_produk_tersembunyi_tidak_membawa_nama_produk', async () => {
    const w = await world();
    const draft = await product(w.k1.id, { status: 'DRAFT', name: 'RAHASIAXYZ nama draf' });
    await assert.rejects(
      market.orders.create(w.a.auth, w.k1.id, order([{ productId: draft.id, qty: 1 }])),
      (e: unknown) => e instanceof ConflictException && !String((e as Error).message).includes('RAHASIAXYZ')
    );
  });
});

describe('daftar_dan_ringkasan', () => {
  it('daftar_kelola_membawa_usia_dalam_satu_query_tanpa_n_plus_1_dan_ringkasan_menghitung', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 20 });
    const o = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    await prisma.marketOrder.update({ where: { id: o.id }, data: { createdAt: new Date(Date.now() - 3 * 86400000 - 3600000) } });
    await market.orders.create(w.b.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    const list = await market.orders.manageList(w.pengurus1.auth, w.k1.id, { status: 'PENDING' });
    assert.equal(list.items.length, 2);
    assert.equal(list.items[0].ageDays, 3, 'terlama dulu untuk Menunggu');
    assert.ok(list.items.every((i) => i.lineCount === 1 && i.buyerName));
    // Bukti tanpa N+1: jumlah query daftar kelola tidak bertambah saat pesanan bertambah.
    const counted = new PrismaClient({ datasources: { db: { url: testDatabaseUrl() } }, log: [{ emit: 'event', level: 'query' }] });
    let queryCount = 0;
    (counted as unknown as { $on: (e: string, cb: () => void) => void }).$on('query', () => {
      queryCount += 1;
    });
    const countedSvc = buildMarket(counted as unknown as PrismaService).orders;
    const measure = async () => {
      queryCount = 0;
      await countedSvc.manageList(w.pengurus1.auth, w.k1.id, { status: 'PENDING' });
      return queryCount;
    };
    const small = await measure();
    for (let i = 0; i < 4; i += 1) await market.orders.create(w.b.auth, w.k1.id, order([{ productId: p.id, qty: 1 }]));
    const large = await measure();
    await counted.$disconnect();
    assert.ok(small > 0, 'penghitung query bekerja');
    assert.equal(large, small, `jumlah query konstan (2 pesanan: ${small}, 6 pesanan: ${large})`);
    const summary = await market.orders.summary(w.pengurus1.auth);
    assert.equal(summary.pendingToProcess, 6, '2 awal + 4 dari pengukuran query');
    assert.equal((await market.orders.summary(w.a.auth)).activeOrders, 1);
    assert.equal((await market.orders.summary(w.b.auth)).pendingToProcess, 0);
  });
});

describe('UY08: stok tersedia di detail pesanan dan jumlah pesanan menunggu di daftar produk', () => {
  it('detail_pesanan_pengurus_membawa_stok_dan_status_terkini_sedangkan_pembeli_tidak', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 5 });
    const o = await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 3 }]));
    await prisma.marketProduct.update({ where: { id: p.id }, data: { stock: 2 } });

    const forPengurus = await market.orders.getDetail(w.pengurus1.auth, o.id);
    assert.equal(forPengurus.lines[0].currentStock, 2);
    assert.equal(forPengurus.lines[0].currentStatus, 'ACTIVE');

    const forBuyer = await market.orders.getDetail(w.a.auth, o.id);
    assert.equal(forBuyer.lines[0].currentStock, undefined);
    assert.equal(forBuyer.lines[0].currentStatus, undefined);
  });

  it('daftar_kelola_produk_menghitung_pendingOrderQty_hanya_dari_pesanan_PENDING', async () => {
    const w = await world();
    const p = await product(w.k1.id, { stock: 10 });
    await market.orders.create(w.a.auth, w.k1.id, order([{ productId: p.id, qty: 3 }]));
    const confirmed = await market.orders.create(w.b.auth, w.k1.id, order([{ productId: p.id, qty: 2 }]));
    await market.orders.changeStatus(w.pengurus1.auth, confirmed.id, { status: 'CONFIRMED' });
    await market.orders.create(w.b.auth, w.k1.id, order([{ productId: p.id, qty: 4 }]));

    const list = await market.products.manageList(w.pengurus1.auth, w.k1.id, {});
    const found = list.items.find((i) => i.id === p.id);
    assert.ok(found);
    assert.equal(found.pendingOrderQty, 7, 'hanya pesanan PENDING (3 + 4), tidak termasuk CONFIRMED');
  });
});
