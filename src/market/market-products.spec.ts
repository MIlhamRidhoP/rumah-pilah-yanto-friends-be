/**
 * PR 4: produk Pasar. Akses (hanya Pengurus komunitas itu menulis), kepemilikan, visibilitas (draf/arsip tersembunyi), stok atomik, foto
 * milik sistem, pencarian aman, dan DTO (mass assignment). Berjalan di rumahpilah_test. Jalankan: pnpm test:market
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { PrismaService } from '../prisma/prisma.service';
import { ChangeOrderStatusDto, CreateOrderDto } from './dto/order.dto';
import { AdjustStockDto, CreateProductDto, UpdateProductDto } from './dto/product.dto';
import { ManageProductsQueryDto, ProductListQueryDto } from './dto/queries.dto';
import {
  OWN_MEDIA,
  authUser,
  buildMarket,
  cleanupMarket,
  createTestPrisma,
  makeMembership,
  makeUser,
  marketKomunitas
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
async function actor(komunitasId: string, role: Role) {
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}
async function world() {
  const k1 = await marketKomunitas(prisma);
  const k2 = await marketKomunitas(prisma);
  return {
    k1,
    k2,
    pengurus1: await actor(k1.id, 'PENGURUS'),
    pengurus2: await actor(k2.id, 'PENGURUS'),
    petugas1: await actor(k1.id, 'PETUGAS'),
    a: await actor(k1.id, 'ANGGOTA'),
    anggota2: await actor(k2.id, 'ANGGOTA')
  };
}
const validProduct = (over: Record<string, unknown> = {}) => ({
  name: `Kompos ${randomUUID().slice(0, 5)}`,
  unit: 'kg',
  price: 15000,
  stock: 10,
  category: 'OLAHAN',
  status: 'ACTIVE',
  ...over
});

describe('produk: hak tulis dan kepemilikan', () => {
  it('hanya_pengurus_komunitas_itu_boleh_menulis_produk_dan_stok', async () => {
    const w = await world();
    for (const who of [
      w.a.auth,
      w.petugas1.auth,
      w.pengurus2.auth,
      w.anggota2.auth,
      authUser((await makeUser(prisma)).id, [], 'SUPER_ADMIN')
    ]) {
      await assert.rejects(market.products.create(who, w.k1.id, validProduct() as never), ForbiddenException);
      await assert.rejects(market.products.manageList(who, w.k1.id, {}), ForbiddenException);
    }
    const p = await market.products.create(w.pengurus1.auth, w.k1.id, validProduct() as never);
    for (const who of [w.a.auth, w.petugas1.auth, w.pengurus2.auth]) {
      await assert.rejects(market.products.update(who, w.k1.id, p.id, { name: 'Dibajak' } as never), ForbiddenException);
      await assert.rejects(market.products.adjustStock(who, w.k1.id, p.id, 5), ForbiddenException);
    }
    // Pengurus komunitas lain memakai rute komunitasnya sendiri untuk produk komunitas ini: dianggap tidak ada.
    await assert.rejects(market.products.update(w.pengurus2.auth, w.k2.id, p.id, { name: 'Dibajak' } as never), NotFoundException);
    await assert.rejects(market.products.adjustStock(w.pengurus2.auth, w.k2.id, p.id, 5), NotFoundException);
    assert.equal((await prisma.marketProduct.findUniqueOrThrow({ where: { id: p.id } })).name, p.name);
  });

  it('pemilik_anggota_harus_anggota_aktif_komunitas_yang_sama_dan_komunitas_tanpa_pemilik_anggota', async () => {
    const w = await world();
    const ok = await market.products.create(
      w.pengurus1.auth,
      w.k1.id,
      validProduct({ ownerType: 'ANGGOTA', ownerMembershipId: w.a.m.id }) as never
    );
    assert.equal(ok.ownerType, 'ANGGOTA');
    for (const bad of [
      { ownerType: 'ANGGOTA' },
      { ownerType: 'ANGGOTA', ownerMembershipId: w.anggota2.m.id },
      { ownerType: 'ANGGOTA', ownerMembershipId: w.petugas1.m.id },
      { ownerType: 'ANGGOTA', ownerMembershipId: 'tidak-ada' },
      { ownerType: 'KOMUNITAS', ownerMembershipId: w.a.m.id }
    ]) {
      await assert.rejects(
        market.products.create(w.pengurus1.auth, w.k1.id, validProduct(bad) as never),
        BadRequestException,
        JSON.stringify(bad)
      );
    }
  });

  it('foto_harus_media_milik_sistem_dan_string_kosong_melepas_foto', async () => {
    const w = await world();
    await assert.rejects(
      market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ photoUrl: 'https://evil.example/x.png' }) as never),
      BadRequestException
    );
    await assert.rejects(
      market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ photoUrl: 'javascript:alert(1)' }) as never),
      BadRequestException
    );
    await assert.rejects(
      market.products.create(
        w.pengurus1.auth,
        w.k1.id,
        validProduct({ photoUrl: 'http://localhost:3333/uploads/knowledge-hub/1700-a-x.png' }) as never
      ),
      BadRequestException,
      'folder lain tidak dianggap foto produk'
    );
    const p = await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ photoUrl: OWN_MEDIA }) as never);
    assert.equal(p.photoUrl, OWN_MEDIA);
    await assert.rejects(
      market.products.update(w.pengurus1.auth, w.k1.id, p.id, { photoUrl: 'https://evil.example/x.png' } as never),
      BadRequestException
    );
    assert.equal((await market.products.update(w.pengurus1.auth, w.k1.id, p.id, { photoUrl: '' } as never)).photoUrl, null);
  });
});

describe('produk: visibilitas dan pencarian', () => {
  it('draf_dan_arsip_hanya_terlihat_pengurus_dan_stok_habis_ditandai', async () => {
    const w = await world();
    const active = await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ name: 'Tas anyaman aktif' }) as never);
    const draft = await market.products.create(
      w.pengurus1.auth,
      w.k1.id,
      validProduct({ name: 'Tas anyaman draf', status: 'DRAFT' }) as never
    );
    const archived = await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ name: 'Tas anyaman arsip' }) as never);
    await market.products.update(w.pengurus1.auth, w.k1.id, archived.id, { status: 'INACTIVE' } as never);
    await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ name: 'Tas anyaman habis', stock: 0 }) as never);
    const names = async (who: typeof w.a.auth) => (await market.products.listForMember(who, w.k1.id, {})).items.map((i) => i.name).sort();
    assert.deepEqual(await names(w.a.auth), ['Tas anyaman aktif', 'Tas anyaman habis']);
    assert.deepEqual(await names(w.petugas1.auth), ['Tas anyaman aktif', 'Tas anyaman habis'], 'Petugas membaca seperti anggota');
    const soldOut = (await market.products.listForMember(w.a.auth, w.k1.id, {})).items.find((i) => i.name === 'Tas anyaman habis');
    assert.equal(soldOut?.soldOut, true);
    // Detail: draf/arsip 404 bagi anggota, terbuka bagi Pengurus; bukan anggota komunitas = 404.
    for (const p of [draft, archived]) {
      await assert.rejects(market.products.findForMember(w.a.auth, p.id), NotFoundException);
      assert.equal((await market.products.findForMember(w.pengurus1.auth, p.id)).id, p.id);
    }
    await assert.rejects(market.products.findForMember(w.anggota2.auth, active.id), NotFoundException);
    await assert.rejects(market.products.listForMember(w.anggota2.auth, w.k1.id, {}), ForbiddenException);
    // Pengurus melihat semuanya (dan filter status), dengan nama pemilik hanya di tampilan kelola.
    assert.equal((await market.products.manageList(w.pengurus1.auth, w.k1.id, {})).items.length, 4);
    assert.deepEqual(
      (await market.products.manageList(w.pengurus1.auth, w.k1.id, { status: 'DRAFT' })).items.map((i) => i.id),
      [draft.id]
    );
    const keys = Object.keys((await market.products.listForMember(w.a.auth, w.k1.id, {})).items[0]).sort();
    assert.ok(!keys.includes('status') && !keys.includes('ownerMembershipId') && !keys.includes('ownerName'), keys.join(','));
  });

  it('pencarian_tidak_meloloskan_wildcard_dan_ukuran_halaman_dibatasi', async () => {
    const w = await world();
    await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ name: 'Diskon 50% kompos' }) as never);
    await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ name: 'Promo 500 gram' }) as never);
    const found = async (q: string) => (await market.products.listForMember(w.a.auth, w.k1.id, { q })).items.length;
    assert.equal(await found('50%'), 1);
    assert.equal(await found('%'), 1, '% dicari apa adanya');
    assert.equal(await found('_'), 0);
    assert.equal(await found('kompos'), 1);
    assert.equal((await market.products.listForMember(w.a.auth, w.k1.id, { pageSize: 1000 })).pageSize <= 50, true);
  });

  it('nama_dan_deskripsi_dengan_html_disimpan_apa_adanya_sebagai_teks', async () => {
    const w = await world();
    const xss = '<img src=x onerror=alert(1)>';
    const p = await market.products.create(
      w.pengurus1.auth,
      w.k1.id,
      validProduct({ name: `Nama ${xss}`, description: `<script>${xss}</script>` }) as never
    );
    const read = await market.products.findForMember(w.a.auth, p.id);
    assert.equal(read.name, `Nama ${xss}`, 'server tidak mengubah teks; tampilan FE merender sebagai teks');
  });
});

describe('produk: kelola (daftar besar, satu produk, pemilik tidak aktif)', () => {
  it('daftar_kelola_sampai_100_per_halaman_dan_satu_produk_bisa_diambil_untuk_edit', async () => {
    const w = await world();
    const first = await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ name: 'Produk pertama' }) as never);
    await prisma.marketProduct.createMany({
      data: Array.from({ length: 60 }, (_, i) => ({
        komunitasId: w.k1.id,
        name: `Massal ${i}`,
        unit: 'pcs',
        price: 1000,
        stock: 1,
        status: 'ACTIVE' as const
      }))
    });
    const page = await market.products.manageList(w.pengurus1.auth, w.k1.id, { pageSize: 100 });
    assert.equal(page.pageSize, 100, 'Pengurus bisa meminta 100 per halaman');
    assert.ok(page.items.length >= 61);
    const one = await market.products.manageOne(w.pengurus1.auth, w.k1.id, first.id);
    assert.equal(one.id, first.id);
    assert.equal(one.status, 'ACTIVE');
    await assert.rejects(market.products.manageOne(w.pengurus2.auth, w.k1.id, first.id), ForbiddenException);
    await assert.rejects(market.products.manageOne(w.pengurus2.auth, w.k2.id, first.id), NotFoundException);
    await assert.rejects(market.products.manageOne(w.a.auth, w.k1.id, first.id), ForbiddenException);
  });

  it('pemilik_anggota_yang_sudah_tidak_aktif_tidak_memblokir_suntingan_lain_tetapi_pemilik_baru_tetap_divalidasi', async () => {
    const w = await world();
    const p = await market.products.create(
      w.pengurus1.auth,
      w.k1.id,
      validProduct({ ownerType: 'ANGGOTA', ownerMembershipId: w.a.m.id }) as never
    );
    await prisma.komunitasMembership.update({ where: { id: w.a.m.id }, data: { status: 'INACTIVE' } });
    const edited = await market.products.update(w.pengurus1.auth, w.k1.id, p.id, {
      price: 21000,
      ownerType: 'ANGGOTA',
      ownerMembershipId: w.a.m.id
    } as never);
    assert.equal(edited.price, 21000, 'harga berubah walau pemilik lama tidak aktif');
    await assert.rejects(
      market.products.update(w.pengurus1.auth, w.k1.id, p.id, { ownerType: 'ANGGOTA', ownerMembershipId: w.anggota2.m.id } as never),
      BadRequestException,
      'pemilik baru dari komunitas lain tetap ditolak'
    );
  });
});

describe('produk: pencarian berdasarkan ID untuk keranjang', () => {
  it('mengembalikan_hanya_produk_aktif_komunitas_itu_walau_lebih_dari_satu_halaman', async () => {
    const w = await world();
    const old = await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ name: 'Produk lama aktif' }) as never);
    const draft = await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ name: 'Produk draf', status: 'DRAFT' }) as never);
    const other = await market.products.create(w.pengurus2.auth, w.k2.id, validProduct({ name: 'Produk komunitas lain' }) as never);
    // 55 produk lebih baru: produk lama jatuh ke luar halaman pertama (maks 50) dan tidak boleh dianggap hilang.
    await prisma.marketProduct.createMany({
      data: Array.from({ length: 55 }, (_, i) => ({
        komunitasId: w.k1.id,
        name: `Massal ${i}`,
        unit: 'pcs',
        price: 1000,
        stock: 1,
        status: 'ACTIVE' as const
      }))
    });
    const page1 = await market.products.listForMember(w.a.auth, w.k1.id, {});
    assert.ok(!page1.items.some((i) => i.id === old.id), 'prasyarat: produk lama tidak ada di halaman pertama');
    const found = await market.products.lookupForMember(w.a.auth, w.k1.id, [old.id, draft.id, other.id, 'tidak-ada', old.id]);
    assert.deepEqual(
      found.items.map((i) => i.id),
      [old.id],
      'hanya aktif, milik komunitas ini, tanpa duplikat'
    );
    assert.deepEqual((await market.products.lookupForMember(w.a.auth, w.k1.id, [])).items, []);
    await assert.rejects(market.products.lookupForMember(w.anggota2.auth, w.k1.id, [old.id]), ForbiddenException);
    await assert.rejects(
      market.products.lookupForMember(
        w.a.auth,
        w.k1.id,
        Array.from({ length: 21 }, () => randomUUID())
      ),
      BadRequestException
    );
    assert.ok(!JSON.stringify(found).includes('status'), 'bentuk anggota: tanpa status internal');
  });
});

describe('produk: stok atomik', () => {
  it('penyesuaian_stok_bersamaan_atomik_dan_tidak_pernah_negatif', async () => {
    const w = await world();
    const p = await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ stock: 5 }) as never);
    await Promise.all(Array.from({ length: 10 }, () => market.products.adjustStock(w.pengurus1.auth, w.k1.id, p.id, 1)));
    assert.equal((await prisma.marketProduct.findUniqueOrThrow({ where: { id: p.id } })).stock, 15, 'tidak ada pembaruan hilang');
    const dec = await Promise.allSettled(
      Array.from({ length: 20 }, () => market.products.adjustStock(w.pengurus1.auth, w.k1.id, p.id, -1))
    );
    assert.equal(dec.filter((r) => r.status === 'fulfilled').length, 15, 'hanya 15 pengurangan yang boleh lolos');
    assert.ok(dec.filter((r) => r.status === 'rejected').every((r) => (r as PromiseRejectedResult).reason instanceof ConflictException));
    assert.equal((await prisma.marketProduct.findUniqueOrThrow({ where: { id: p.id } })).stock, 0);
    for (const bad of [0, 1.5, NaN, 1_000_001, -1_000_001, '3' as unknown as number]) {
      await assert.rejects(market.products.adjustStock(w.pengurus1.auth, w.k1.id, p.id, bad), BadRequestException, String(bad));
    }
  });
});

describe('Produk saya dan ringkasan', () => {
  it('pemilik_anggota_melihat_produknya_hanya_baca_dan_non_pemilik_tidak', async () => {
    const w = await world();
    const mine = await market.products.create(
      w.pengurus1.auth,
      w.k1.id,
      validProduct({ name: 'Produk milik A', ownerType: 'ANGGOTA', ownerMembershipId: w.a.m.id, status: 'DRAFT' }) as never
    );
    await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ name: 'Produk komunitas' }) as never);
    const list = await market.products.mine(w.a.auth);
    assert.deepEqual(
      list.map((i) => i.id),
      [mine.id]
    );
    assert.equal(list[0].status, 'DRAFT');
    assert.deepEqual(await market.products.mine(w.petugas1.auth), []);
    assert.equal((await market.orders.summary(w.a.auth)).ownsProducts, true);
    assert.equal((await market.orders.summary(w.petugas1.auth)).ownsProducts, false);
    // Anggota pemilik tidak punya hak tulis.
    await assert.rejects(market.products.update(w.a.auth, w.k1.id, mine.id, { name: 'Ubah' } as never), ForbiddenException);
    await assert.rejects(market.products.adjustStock(w.a.auth, w.k1.id, mine.id, 1), ForbiddenException);
  });
});

describe('DTO: mass assignment dan batas', () => {
  const check = async <T extends object>(cls: new () => T, plain: object) => {
    const obj = plainToInstance(cls, plain);
    const errors = await validate(obj, { whitelist: true });
    return { obj: obj as Record<string, unknown>, errors };
  };

  it('pesanan_membuang_harga_status_dan_pemilik_dari_body_dan_menolak_jumlah_tidak_sah', async () => {
    const { obj, errors } = await check(CreateOrderDto, {
      items: [{ productId: 'p1', qty: 2, unitPrice: 1, subtotal: 1 }],
      idempotencyKey: 'abcdefgh-1234',
      totalAmount: 1,
      status: 'COMPLETED',
      buyerMembershipId: 'x',
      komunitasId: 'y'
    });
    assert.equal(errors.length, 0, JSON.stringify(errors));
    const defined = (o: Record<string, unknown>) =>
      Object.keys(o)
        .filter((k) => o[k] !== undefined)
        .sort();
    assert.deepEqual(defined(obj), ['idempotencyKey', 'items']);
    assert.deepEqual(defined((obj.items as Record<string, unknown>[])[0]), ['productId', 'qty']);
    for (const qty of [0, -1, 1.5, 10000, '2', null]) {
      assert.ok(
        (await check(CreateOrderDto, { items: [{ productId: 'p1', qty }], idempotencyKey: 'abcdefgh-1234' })).errors.length > 0,
        String(qty)
      );
    }
    assert.ok((await check(CreateOrderDto, { items: [], idempotencyKey: 'abcdefgh-1234' })).errors.length > 0);
    assert.ok((await check(CreateOrderDto, { items: [{ productId: 'p1', qty: 1 }], idempotencyKey: 'pendek' })).errors.length > 0);
    assert.ok((await check(CreateOrderDto, { items: [{ productId: 'p1', qty: 1 }], idempotencyKey: 'ada spasi !!!' })).errors.length > 0);
    assert.ok(
      (await check(CreateOrderDto, { items: Array(21).fill({ productId: 'p1', qty: 1 }), idempotencyKey: 'abcdefgh-1234' })).errors.length >
        0
    );
    assert.ok(
      (await check(CreateOrderDto, { items: [{ productId: 'p1', qty: 1 }], idempotencyKey: 'abcdefgh-1234', note: 'x'.repeat(301) })).errors
        .length > 0
    );
  });

  it('status_pesanan_hanya_nilai_yang_dikenal', async () => {
    assert.equal((await check(ChangeOrderStatusDto, { status: 'CONFIRMED' })).errors.length, 0);
    for (const status of ['PENDING', 'SELESAI', '', 'completed', null])
      assert.ok((await check(ChangeOrderStatusDto, { status })).errors.length > 0, String(status));
  });

  it('produk_menolak_harga_stok_dan_status_tidak_sah_dan_membuang_field_lain', async () => {
    const { obj, errors } = await check(CreateProductDto, { ...validProduct(), id: 'x', komunitasId: 'k', createdAt: 'x' });
    assert.equal(errors.length, 0, JSON.stringify(errors));
    assert.ok(obj.id === undefined && obj.komunitasId === undefined && obj.createdAt === undefined);
    for (const bad of [
      { price: 0 },
      { price: -5 },
      { price: 1.5 },
      { price: 100_000_001 },
      { stock: -1 },
      { stock: 1.5 },
      { stock: 1_000_001 },
      { name: ' ' },
      { name: 'x'.repeat(121) },
      { unit: '' },
      { unit: 'x'.repeat(21) },
      { status: 'INACTIVE' },
      { category: 'LAIN' },
      { description: 'x'.repeat(1001) }
    ]) {
      assert.ok((await check(CreateProductDto, validProduct(bad))).errors.length > 0, JSON.stringify(bad));
    }
    const upd = await check(UpdateProductDto, { stock: 999, status: 'INACTIVE', komunitasId: 'k' });
    assert.ok(upd.obj.stock === undefined && upd.obj.komunitasId === undefined, 'stok hanya lewat penyesuaian atomik');
    assert.equal((await check(AdjustStockDto, { delta: 3 })).errors.length, 0);
    assert.ok((await check(AdjustStockDto, { delta: 1.5 })).errors.length > 0);
  });
});

describe('produk: penanda Dari olahan', () => {
  it('bawaan_false_dibuat_true_difilter_diubah_dan_anggota_tidak_boleh_menulis', async () => {
    const w = await world();
    const plain = await market.products.create(w.pengurus1.auth, w.k1.id, validProduct() as never);
    assert.equal(plain.fromProcessing, false);
    const olahan = await market.products.create(w.pengurus1.auth, w.k1.id, validProduct({ fromProcessing: true }) as never);
    assert.equal(olahan.fromProcessing, true);
    // Ringkasan anggota dan detail mengembalikan penanda.
    const all = await market.products.listForMember(w.a.auth, w.k1.id, {});
    assert.equal(all.items.find((i) => i.id === olahan.id)?.fromProcessing, true);
    assert.equal(all.items.find((i) => i.id === plain.id)?.fromProcessing, false);
    assert.equal((await market.products.findForMember(w.a.auth, olahan.id)).fromProcessing, true);
    // Filter.
    const only = await market.products.listForMember(w.a.auth, w.k1.id, { fromProcessing: true });
    assert.deepEqual(
      only.items.map((i) => i.id),
      [olahan.id]
    );
    const notOnly = await market.products.manageList(w.pengurus1.auth, w.k1.id, { fromProcessing: false });
    assert.deepEqual(
      notOnly.items.map((i) => i.id),
      [plain.id]
    );
    assert.equal((await market.products.manageList(w.pengurus1.auth, w.k1.id, { fromProcessing: true })).total, 1);
    // Ubah dua arah; tanpa field tidak mengubah nilai.
    assert.equal((await market.products.update(w.pengurus1.auth, w.k1.id, plain.id, { fromProcessing: true })).fromProcessing, true);
    assert.equal((await market.products.update(w.pengurus1.auth, w.k1.id, plain.id, { name: 'Nama baru' })).fromProcessing, true);
    assert.equal((await market.products.update(w.pengurus1.auth, w.k1.id, plain.id, { fromProcessing: false })).fromProcessing, false);
    // Hak tulis tetap hanya Pengurus komunitas itu.
    for (const who of [w.a.auth, w.petugas1.auth, w.pengurus2.auth]) {
      await assert.rejects(market.products.create(who, w.k1.id, validProduct({ fromProcessing: true }) as never), ForbiddenException);
      await assert.rejects(market.products.update(who, w.k1.id, olahan.id, { fromProcessing: false }), ForbiddenException);
    }
    assert.equal((await market.products.manageOne(w.pengurus1.auth, w.k1.id, olahan.id)).fromProcessing, true);
  });

  it('dto_menerima_boolean_menolak_bukan_boolean_dan_query_mengubah_string', async () => {
    const check = async <T extends object>(cls: new () => T, plain: object) => {
      const obj = plainToInstance(cls, plain);
      return { obj: obj as Record<string, unknown>, errors: await validate(obj, { whitelist: true }) };
    };
    assert.equal((await check(CreateProductDto, validProduct({ fromProcessing: true }))).errors.length, 0);
    assert.equal((await check(UpdateProductDto, { fromProcessing: false })).errors.length, 0);
    for (const bad of ['true', 1]) {
      assert.ok((await check(CreateProductDto, validProduct({ fromProcessing: bad }))).errors.length > 0, String(bad));
    }
    const q = await check(ProductListQueryDto, { fromProcessing: 'true' });
    assert.equal(q.errors.length, 0);
    assert.equal(q.obj.fromProcessing, true);
    assert.equal((await check(ManageProductsQueryDto, { fromProcessing: 'false' })).obj.fromProcessing, false);
    assert.ok((await check(ProductListQueryDto, { fromProcessing: 'abc' })).errors.length > 0);
  });
});
