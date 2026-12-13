/**
 * Sisa tahap 6-7 (keputusan pemilik 12 Des 2026): sisa kg catatan olahan, waktu status + ringkasan bulan Pesanan Pasar, initialStock hadiah,
 * dan izin pemilik produk anggota memproses pesanan atas produknya. Berjalan di rumahpilah_test (butuh migrasi 20261212120000_sisa_tahap6_7).
 * Jalankan: pnpm test:sisa-tahap6-7 (lewat pembungkus uji).
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { AuthUser } from '@green-community/types';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ProcessingService, wibDateKey } from '../processing/processing.service';
import { RewardsService } from '../rewards/rewards.service';
import { makeKomunitas } from '../savings/test-support';
import { CreateProductFromProcessingDto } from './dto/product.dto';
import { authUser, buildMarket, cleanupMarket, createTestPrisma, makeMembership, makeUser, marketKomunitas } from './market-test-support';

let prisma: PrismaService;
let market: ReturnType<typeof buildMarket>;
let processing: ProcessingService;
let rewards: RewardsService;
const komunitasIds: string[] = [];
const userIds: string[] = [];
const rewardIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  market = buildMarket(prisma);
  processing = new ProcessingService(prisma, { notify: async () => undefined } as never);
  rewards = new RewardsService(prisma, new PointsWalletService(prisma), { notify: async () => undefined } as never);
});
after(async () => {
  const k = { in: komunitasIds };
  await prisma.auditLog.deleteMany({ where: { OR: [{ komunitasId: k }, { actorId: { in: userIds } }] } });
  if (rewardIds.length > 0) {
    await prisma.auditLog.deleteMany({ where: { entityType: 'RewardCatalogItem', entityId: { in: rewardIds } } });
    await prisma.rewardRedemption.deleteMany({ where: { rewardId: { in: rewardIds } } });
    await prisma.rewardCatalogItem.deleteMany({ where: { id: { in: rewardIds } } });
  }
  await prisma.marketOrder.deleteMany({ where: { komunitasId: k } });
  await prisma.marketProduct.deleteMany({ where: { komunitasId: k } });
  await prisma.processingRecord.deleteMany({ where: { komunitasId: k } });
  await prisma.processingType.deleteMany({ where: { komunitasId: k } });
  await cleanupMarket(prisma);
  await prisma.$disconnect();
});

type Role = 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';
interface Person {
  user: { id: string };
  m: { id: string };
  auth: AuthUser;
}
async function person(komunitasId: string, role: Role): Promise<Person> {
  const user = await makeUser(prisma);
  userIds.push(user.id);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}
const today = () => wibDateKey(new Date());

describe('sisa kg catatan olahan', () => {
  async function setup() {
    const k = await marketKomunitas(prisma);
    komunitasIds.push(k.id);
    const pengurus = await person(k.id, 'PENGURUS');
    const t1 = await processing.createType(k.id, { name: `Kompos ${randomUUID().slice(0, 4)}` }, pengurus.auth);
    const t2 = await processing.createType(k.id, { name: `Maggot ${randomUUID().slice(0, 4)}` }, pengurus.auth);
    const rec = (typeId: string, kg: number) =>
      processing.createRecord(k.id, { typeId, quantityKg: kg, recordedOn: today() }, pengurus.auth);
    const make = (body: Record<string, unknown>) =>
      market.products.createFromProcessing(pengurus.auth, k.id, { price: 1000, ...body } as never);
    return { k, pengurus, t1, t2, rec, make };
  }
  const listed = async (s: Awaited<ReturnType<typeof setup>>, id: string) =>
    (await processing.listRecords(s.k.id, {}, s.pengurus.auth)).items.find((x) => x.id === id);

  it('pemakaian_sebagian_beberapa_produk_total_tidak_melebihi_jumlah_catatan', async () => {
    const s = await setup();
    const r = await s.rec(s.t1.id, 5);
    assert.equal(r.usedKg, 0);
    assert.equal(r.sisaKg, 5);
    const p1 = await s.make({ items: [{ recordId: r.id, usedKg: 2 }] });
    assert.equal(p1.olahan.totalKg, 2);
    let row = await listed(s, r.id);
    assert.equal(row?.usedKg, 2);
    assert.equal(row?.sisaKg, 3);
    assert.equal(row?.productId, p1.id);
    const p2 = await s.make({ items: [{ recordId: r.id, usedKg: 3 }] });
    row = await listed(s, r.id);
    assert.equal(row?.usedKg, 5);
    assert.equal(row?.sisaKg, 0);
    assert.equal(row?.productId, p2.id, 'productId = produk terakhir');
    await assert.rejects(s.make({ items: [{ recordId: r.id, usedKg: 0.01 }] }), ConflictException);
    assert.equal(await prisma.marketProductProcessingRecord.count({ where: { recordId: r.id } }), 2);
  });

  it('sisa_tidak_cukup_409_dengan_pesan_jelas_dan_tanpa_produk_setengah_jadi', async () => {
    const s = await setup();
    const r = await s.rec(s.t1.id, 4);
    const before = await prisma.marketProduct.count({ where: { komunitasId: s.k.id } });
    await assert.rejects(s.make({ items: [{ recordId: r.id, usedKg: 4.5 }] }), /Sisa catatan olahan tinggal 4 kg/);
    assert.equal(await prisma.marketProduct.count({ where: { komunitasId: s.k.id } }), before);
  });

  it('balapan_dua_pengurus_memakai_sisa_sama_hanya_satu_menang', async () => {
    const s = await setup();
    const r = await s.rec(s.t1.id, 5);
    const results = await Promise.allSettled([
      s.make({ items: [{ recordId: r.id, usedKg: 3 }] }),
      s.make({ items: [{ recordId: r.id, usedKg: 3 }] })
    ]);
    assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
    const lost = results.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    assert.ok(lost.reason instanceof ConflictException);
    assert.equal((await listed(s, r.id))?.usedKg, 3);
  });

  it('kompatibel_recordIds_lama_memakai_seluruh_sisa_dan_menolak_bila_sisa_0', async () => {
    const s = await setup();
    const r1 = await s.rec(s.t1.id, 3);
    const r2 = await s.rec(s.t1.id, 4.25);
    await s.make({ items: [{ recordId: r2.id, usedKg: 1.25 }] });
    const out = await s.make({ recordIds: [r1.id, r2.id] });
    assert.equal(out.olahan.totalKg, 6, '3 + sisa 3');
    assert.equal((await listed(s, r1.id))?.sisaKg, 0);
    assert.equal((await listed(s, r2.id))?.sisaKg, 0);
    await assert.rejects(s.make({ recordIds: [r1.id] }), ConflictException);
  });

  it('validasi_jenis_sama_terhapus_komunitas_lain_dan_duplikat', async () => {
    const s = await setup();
    const a = await s.rec(s.t1.id, 2);
    const b = await s.rec(s.t2.id, 2);
    await assert.rejects(
      s.make({
        items: [
          { recordId: a.id, usedKg: 1 },
          { recordId: b.id, usedKg: 1 }
        ]
      }),
      /berjenis sama/
    );
    await assert.rejects(
      s.make({
        items: [
          { recordId: a.id, usedKg: 1 },
          { recordId: a.id, usedKg: 1 }
        ]
      }),
      BadRequestException
    );
    await processing.removeRecord(s.k.id, b.id, s.pengurus.auth, 'salah catat uji');
    await assert.rejects(s.make({ items: [{ recordId: b.id, usedKg: 1 }] }), BadRequestException);
    const other = await setup();
    await assert.rejects(other.make({ items: [{ recordId: a.id, usedKg: 1 }] }), BadRequestException);
  });

  it('dto_menerima_items_atau_recordIds_dan_menolak_kosong_atau_desimal_berlebih', async () => {
    const ok = await validate(plainToInstance(CreateProductFromProcessingDto, { items: [{ recordId: 'x', usedKg: 1.5 }], price: 1000 }));
    assert.equal(ok.length, 0);
    const lama = await validate(plainToInstance(CreateProductFromProcessingDto, { recordIds: ['x'], price: 1000 }));
    assert.equal(lama.length, 0);
    assert.ok((await validate(plainToInstance(CreateProductFromProcessingDto, { price: 1000 }))).length > 0);
    assert.ok(
      (await validate(plainToInstance(CreateProductFromProcessingDto, { items: [{ recordId: 'x', usedKg: 1.234 }], price: 1000 }))).length >
        0
    );
    assert.ok(
      (await validate(plainToInstance(CreateProductFromProcessingDto, { items: [{ recordId: 'x', usedKg: 0 }], price: 1000 }))).length > 0
    );
  });

  it('hapus_ganti_jenis_dan_koreksi_qty_ditolak_sesuai_usedKg', async () => {
    const s = await setup();
    const r = await s.rec(s.t1.id, 5);
    const free = await s.rec(s.t1.id, 5);
    await s.make({ items: [{ recordId: r.id, usedKg: 2 }] });
    await assert.rejects(processing.removeRecord(s.k.id, r.id, s.pengurus.auth, 'alasan hapus uji'), ConflictException);
    await assert.rejects(
      processing.correctRecord(s.k.id, r.id, { typeId: s.t2.id, reason: 'salah jenis uji' } as never, s.pengurus.auth),
      ConflictException
    );
    await assert.rejects(
      processing.correctRecord(s.k.id, r.id, { quantityKg: 1.99, reason: 'turunkan uji' } as never, s.pengurus.auth),
      /di bawah 2 kg/
    );
    const ok = await processing.correctRecord(s.k.id, r.id, { quantityKg: 2, reason: 'pas dengan pemakaian' } as never, s.pengurus.auth);
    assert.equal(ok.sisaKg, 0);
    const up = await processing.correctRecord(s.k.id, r.id, { quantityKg: 8, reason: 'tambah jumlah uji' } as never, s.pengurus.auth);
    assert.equal(up.sisaKg, 6);
    // Catatan yang belum dipakai tetap bebas dihapus dan diganti jenisnya.
    const moved = await processing.correctRecord(s.k.id, free.id, { typeId: s.t2.id, reason: 'ganti jenis uji' } as never, s.pengurus.auth);
    assert.equal(moved.typeId, s.t2.id);
    assert.deepEqual(await processing.removeRecord(s.k.id, free.id, s.pengurus.auth, 'hapus bebas uji'), { id: free.id, deleted: true });
  });

  it('migrasi_backfill_baris_lama_usedKg_sama_dengan_jumlah_catatan', async () => {
    // Memeriksa kolom/indeks hasil migrasi: usedKg wajib, unik (productId, recordId), recordId boleh berulang antar produk.
    const s = await setup();
    const r = await s.rec(s.t1.id, 3);
    const p1 = await s.make({ recordIds: [r.id] });
    assert.equal(Number((await prisma.marketProductProcessingRecord.findFirstOrThrow({ where: { productId: p1.id } })).usedKg), 3);
    await assert.rejects(
      prisma.marketProductProcessingRecord.create({
        data: { productId: p1.id, recordId: r.id, usedKg: 1, createdById: s.pengurus.user.id }
      })
    );
  });
});

describe('Pesanan Pasar: waktu status dan ringkasan bulan', () => {
  async function setup() {
    const k = await marketKomunitas(prisma);
    komunitasIds.push(k.id);
    const pengurus = await person(k.id, 'PENGURUS');
    const buyer = await person(k.id, 'ANGGOTA');
    const product = await market.products.create(pengurus.auth, k.id, {
      name: `Kompos ${randomUUID().slice(0, 5)}`,
      unit: 'kg',
      price: 10000,
      stock: 50,
      category: 'OLAHAN',
      status: 'ACTIVE'
    } as never);
    const order = async (qty = 2) =>
      market.orders.create(buyer.auth, k.id, { items: [{ productId: product.id, qty }], idempotencyKey: randomUUID() } as never);
    return { k, pengurus, buyer, product, order };
  }

  it('timestamp_diisi_tiap_perubahan_status_dan_ada_di_respons', async () => {
    const s = await setup();
    const o1 = await s.order();
    assert.equal(o1.confirmedAt, null);
    const c = await market.orders.changeStatus(s.pengurus.auth, o1.id, { status: 'CONFIRMED' } as never);
    assert.ok(c.confirmedAt);
    const d = await market.orders.changeStatus(s.pengurus.auth, o1.id, { status: 'COMPLETED' } as never);
    assert.ok(d.completedAt);
    assert.equal(d.confirmedAt, c.confirmedAt);
    const o2 = await s.order();
    const rj = await market.orders.changeStatus(s.pengurus.auth, o2.id, { status: 'REJECTED', reason: 'habis' } as never);
    assert.ok(rj.rejectedAt);
    const o3 = await s.order();
    const cn = await market.orders.changeStatus(s.buyer.auth, o3.id, { status: 'CANCELLED' } as never);
    assert.ok(cn.cancelledAt);
  });

  it('ringkasan_bulan_pendapatan_selesai_dan_baru_menurut_bulan_WIB', async () => {
    const s = await setup();
    const done = async (qty: number) => {
      const o = await s.order(qty);
      await market.orders.changeStatus(s.pengurus.auth, o.id, { status: 'CONFIRMED' } as never);
      return market.orders.changeStatus(s.pengurus.auth, o.id, { status: 'COMPLETED' } as never);
    };
    const a = await done(2); // 20.000
    const b = await done(1); // 10.000 (dipindah ke bulan lain)
    await s.order(); // PENDING
    await s.order(); // PENDING
    // 31 Mei 2026 17:30 UTC = 1 Juni 2026 00:30 WIB (masuk Juni WIB), pesanan b ke 30 Mei 2026 (Mei).
    await prisma.marketOrder.update({ where: { id: a.id }, data: { completedAt: new Date('2026-05-31T17:30:00Z') } });
    await prisma.marketOrder.update({ where: { id: b.id }, data: { completedAt: new Date('2026-05-30T05:00:00Z') } });
    const juni = await market.orders.manageSummary(s.pengurus.auth, s.k.id, '2026-06');
    assert.deepEqual(juni, { month: '2026-06', pendapatanBulanIni: 20000, pesananSelesai: 1, pesananBaru: 2 });
    const mei = await market.orders.manageSummary(s.pengurus.auth, s.k.id, '2026-05');
    assert.equal(mei.pendapatanBulanIni, 10000);
    assert.equal(mei.pesananSelesai, 1);
    // Batas akhir: 30 Juni 2026 17:00 UTC = 1 Juli 00:00 WIB masuk Juli.
    await prisma.marketOrder.update({ where: { id: a.id }, data: { completedAt: new Date('2026-06-30T17:00:00Z') } });
    assert.equal((await market.orders.manageSummary(s.pengurus.auth, s.k.id, '2026-06')).pesananSelesai, 0);
    assert.equal((await market.orders.manageSummary(s.pengurus.auth, s.k.id, '2026-07')).pendapatanBulanIni, 20000);
    const sekarang = await market.orders.manageSummary(s.pengurus.auth, s.k.id);
    assert.match(sekarang.month, /^\d{4}-\d{2}$/);
  });

  it('ringkasan_hanya_pengurus_komunitas_itu_dan_bulan_harus_valid', async () => {
    const s = await setup();
    await assert.rejects(market.orders.manageSummary(s.buyer.auth, s.k.id, '2026-06'), ForbiddenException);
    const other = await setup();
    await assert.rejects(market.orders.manageSummary(other.pengurus.auth, s.k.id, '2026-06'), ForbiddenException);
    await assert.rejects(market.orders.manageSummary(s.pengurus.auth, s.k.id, '2026-13'), BadRequestException);
  });

  it('backfill_SQL_migrasi_mengisi_waktu_dari_updatedAt_sesuai_status', async () => {
    const s = await setup();
    const o = await s.order();
    await market.orders.changeStatus(s.pengurus.auth, o.id, { status: 'CONFIRMED' } as never);
    await market.orders.changeStatus(s.pengurus.auth, o.id, { status: 'COMPLETED' } as never);
    await prisma.marketOrder.update({ where: { id: o.id }, data: { completedAt: null } });
    await prisma.$executeRaw`UPDATE "market_orders" SET "completedAt" = "updatedAt" WHERE "status" = 'COMPLETED' AND "completedAt" IS NULL AND id = ${o.id}`;
    const row = await prisma.marketOrder.findUniqueOrThrow({ where: { id: o.id } });
    assert.equal(row.completedAt?.getTime(), row.updatedAt.getTime());
  });
});

describe('hadiah: initialStock', () => {
  async function actors() {
    const k = await makeKomunitas(prisma);
    komunitasIds.push(k.id);
    const pengurus = await person(k.id, 'PENGURUS');
    return { k, pengurus };
  }
  const create = async (a: Awaited<ReturnType<typeof actors>>, stock?: number) => {
    const r = await rewards.create(
      {
        name: `Hadiah ${randomUUID().slice(0, 5)}`,
        category: 'LAINNYA' as never,
        costPoints: 100,
        komunitasId: a.k.id,
        ...(stock !== undefined ? { stock } : {})
      } as never,
      a.pengurus.user.id,
      a.pengurus.auth
    );
    rewardIds.push(r.id);
    return r;
  };
  const patch = (a: Awaited<ReturnType<typeof actors>>, id: string, stock: number | null) =>
    rewards.update(id, { stock } as never, a.pengurus.user.id, a.pengurus.auth);

  it('dibuat_terbatas_initialStock_sama_dengan_stok_tanpa_batas_null', async () => {
    const a = await actors();
    assert.equal((await create(a, 10)).initialStock, 10);
    assert.equal((await create(a)).initialStock, null);
  });

  it('stok_naik_menambah_initialStock_turun_tidak_mengubah_kecuali_melebihi', async () => {
    const a = await actors();
    const r = await create(a, 10);
    assert.equal((await patch(a, r.id, 15)).initialStock, 15);
    assert.equal((await patch(a, r.id, 6)).initialStock, 15, 'turun tidak mengubah');
    assert.equal((await patch(a, r.id, 9)).initialStock, 18, 'naik 3 dari 6: 15 + 3');
    // stok sekarang 9 dan awal 18; sebagian terpakai (penukaran) lalu stok dinaikkan.
    assert.equal((await patch(a, r.id, null)).initialStock, null, 'tanpa batas -> null');
    assert.equal((await patch(a, r.id, 7)).initialStock, 7, 'kembali terbatas: awal = stok');
  });

  it('backfill_SQL_stok_ditambah_penukaran_tidak_dibatalkan_hanya_hadiah_terbatas', async () => {
    const a = await actors();
    const warga = await person(a.k.id, 'ANGGOTA');
    const limited = await create(a, 7);
    const unlimited = await create(a);
    for (const status of ['PENDING', 'FULFILLED', 'CANCELLED'] as const) {
      await prisma.rewardRedemption.create({ data: { membershipId: warga.m.id, rewardId: limited.id, pointsSpent: 100, status } });
    }
    await prisma.rewardCatalogItem.updateMany({ where: { id: { in: [limited.id, unlimited.id] } }, data: { initialStock: null } });
    await prisma.$executeRaw`UPDATE "reward_catalog_items" c SET "initialStock" = c."stock" + (SELECT COUNT(*) FROM "reward_redemptions" x WHERE x."rewardId" = c."id" AND x."status" <> 'CANCELLED') WHERE c."stock" IS NOT NULL AND c.id IN (${limited.id}, ${unlimited.id})`;
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: limited.id } })).initialStock, 9);
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: unlimited.id } })).initialStock, null);
  });
});

describe('pemilik produk anggota memproses pesanan', () => {
  async function setup() {
    const k = await marketKomunitas(prisma);
    komunitasIds.push(k.id);
    const pengurus = await person(k.id, 'PENGURUS');
    const owner = await person(k.id, 'ANGGOTA');
    const otherOwner = await person(k.id, 'ANGGOTA');
    const plain = await person(k.id, 'ANGGOTA');
    const buyer = await person(k.id, 'ANGGOTA');
    const mk = (ownerP: Person | null, price = 5000) =>
      market.products.create(pengurus.auth, k.id, {
        name: `Produk ${randomUUID().slice(0, 5)}`,
        unit: 'pcs',
        price,
        stock: 20,
        category: 'OLAHAN',
        status: 'ACTIVE',
        ...(ownerP ? { ownerType: 'ANGGOTA', ownerMembershipId: ownerP.m.id } : {})
      } as never);
    const pOwn = await mk(owner);
    const pOwn2 = await mk(owner);
    const pOther = await mk(otherOwner);
    const pKomunitas = await mk(null);
    const order = (...productIds: string[]) =>
      market.orders.create(buyer.auth, k.id, {
        items: productIds.map((productId) => ({ productId, qty: 1 })),
        idempotencyKey: randomUUID()
      } as never);
    return { k, pengurus, owner, otherOwner, plain, buyer, pOwn, pOwn2, pOther, pKomunitas, order };
  }

  it('pemilik_menerima_dan_menyelesaikan_pesanan_milik_sendiri_dengan_audit_dan_notifikasi_pembeli', async () => {
    const s = await setup();
    const o = await s.order(s.pOwn.id, s.pOwn2.id);
    const detail = await market.orders.getDetail(s.owner.auth, o.id);
    assert.equal(detail.viewerIsProductOwner, true);
    const c = await market.orders.changeStatus(s.owner.auth, o.id, { status: 'CONFIRMED' } as never);
    assert.ok(c.confirmedAt);
    assert.equal(
      (await prisma.marketProduct.findUniqueOrThrow({ where: { id: s.pOwn.id } })).stock,
      19,
      'stok dikurangi seperti alur Pengurus'
    );
    const d = await market.orders.changeStatus(s.owner.auth, o.id, { status: 'COMPLETED' } as never);
    assert.equal(d.status, 'COMPLETED');
    assert.equal(
      await prisma.auditLog.count({ where: { action: 'MARKET_ORDER_STATUS_BY_OWNER', entityId: o.id, actorId: s.owner.user.id } }),
      2
    );
    assert.ok(market.notices.some((n) => n.userId === s.buyer.user.id && n.title === 'Pesanan selesai'));
  });

  it('pemilik_menolak_wajib_alasan_dan_tidak_boleh_membatalkan_pesanan_terkonfirmasi', async () => {
    const s = await setup();
    const o = await s.order(s.pOwn.id);
    await assert.rejects(market.orders.changeStatus(s.owner.auth, o.id, { status: 'REJECTED' } as never), /Alasan penolakan wajib/);
    const r = await market.orders.changeStatus(s.owner.auth, o.id, { status: 'REJECTED', reason: 'stok rusak' } as never);
    assert.ok(r.rejectedAt);
    const o2 = await s.order(s.pOwn.id);
    await market.orders.changeStatus(s.owner.auth, o2.id, { status: 'CONFIRMED' } as never);
    await assert.rejects(market.orders.changeStatus(s.owner.auth, o2.id, { status: 'CANCELLED' } as never), ForbiddenException);
    // Pengurus tetap bisa.
    const cn = await market.orders.changeStatus(s.pengurus.auth, o2.id, { status: 'CANCELLED' } as never);
    assert.equal(cn.status, 'CANCELLED');
  });

  it('pesanan_campuran_orang_lain_dan_anggota_bukan_pemilik_ditolak_pengurus_tetap_bisa', async () => {
    const s = await setup();
    const mixed = await s.order(s.pOwn.id, s.pOther.id);
    const withKomunitas = await s.order(s.pOwn.id, s.pKomunitas.id);
    for (const o of [mixed, withKomunitas]) {
      await assert.rejects(market.orders.changeStatus(s.owner.auth, o.id, { status: 'CONFIRMED' } as never), NotFoundException);
      await assert.rejects(market.orders.getDetail(s.owner.auth, o.id), NotFoundException);
    }
    const mine = await s.order(s.pOwn.id);
    await assert.rejects(market.orders.changeStatus(s.otherOwner.auth, mine.id, { status: 'CONFIRMED' } as never), NotFoundException);
    await assert.rejects(market.orders.changeStatus(s.plain.auth, mine.id, { status: 'CONFIRMED' } as never), NotFoundException);
    assert.equal((await market.orders.changeStatus(s.pengurus.auth, mixed.id, { status: 'CONFIRMED' } as never)).status, 'CONFIRMED');
  });

  it('pemilik_di_komunitas_lain_atau_keanggotaan_tidak_aktif_ditolak', async () => {
    const s = await setup();
    const mine = await s.order(s.pOwn.id);
    const elsewhere = await marketKomunitas(prisma);
    komunitasIds.push(elsewhere.id);
    const m2 = await makeMembership(prisma, s.owner.user.id, elsewhere.id, 'ANGGOTA');
    const asOtherKomunitasOnly = authUser(s.owner.user.id, [{ membershipId: m2.id, komunitasId: elsewhere.id, role: 'ANGGOTA' }]);
    await assert.rejects(market.orders.changeStatus(asOtherKomunitasOnly, mine.id, { status: 'CONFIRMED' } as never), NotFoundException);
    // Keanggotaan nonaktif tidak dimuat JwtStrategy (user.memberships kosong) -> tidak punya akses.
    await assert.rejects(
      market.orders.changeStatus(authUser(s.owner.user.id, []), mine.id, { status: 'CONFIRMED' } as never),
      NotFoundException
    );
  });

  it('daftar_owner_orders_lintas_komunitas_filter_status_dan_canManage', async () => {
    const s = await setup();
    const own = await s.order(s.pOwn.id);
    const mixed = await s.order(s.pOwn.id, s.pOther.id);
    await s.order(s.pOther.id);
    await market.orders.changeStatus(s.owner.auth, own.id, { status: 'CONFIRMED' } as never);
    const all = await market.orders.listOwnerOrders(s.owner.auth, {} as never);
    assert.equal(all.total, 2);
    assert.equal(all.items.find((x) => x.id === own.id)?.canManage, true);
    assert.equal(all.items.find((x) => x.id === mixed.id)?.canManage, false);
    assert.equal(all.items.find((x) => x.id === mixed.id)?.myLines.length, 1);
    const pending = await market.orders.listOwnerOrders(s.owner.auth, { status: 'PENDING' } as never);
    assert.deepEqual(
      pending.items.map((x) => x.id),
      [mixed.id]
    );
    assert.equal((await market.orders.listOwnerOrders(s.plain.auth, {} as never)).total, 0);
    // Lintas komunitas: pengguna yang sama pemilik produk di komunitas kedua.
    const k2 = await marketKomunitas(prisma);
    komunitasIds.push(k2.id);
    const peng2 = await person(k2.id, 'PENGURUS');
    const buyer2 = await person(k2.id, 'ANGGOTA');
    const m2 = await makeMembership(prisma, s.owner.user.id, k2.id, 'ANGGOTA');
    const p2 = await market.products.create(peng2.auth, k2.id, {
      name: 'Lintas',
      unit: 'pcs',
      price: 1000,
      stock: 5,
      category: 'OLAHAN',
      status: 'ACTIVE',
      ownerType: 'ANGGOTA',
      ownerMembershipId: m2.id
    } as never);
    const o2 = await market.orders.create(buyer2.auth, k2.id, {
      items: [{ productId: p2.id, qty: 1 }],
      idempotencyKey: randomUUID()
    } as never);
    const both = authUser(s.owner.user.id, [
      { membershipId: s.owner.m.id, komunitasId: s.k.id, role: 'ANGGOTA' },
      { membershipId: m2.id, komunitasId: k2.id, role: 'ANGGOTA' }
    ]);
    const lintas = await market.orders.listOwnerOrders(both, {} as never);
    assert.equal(lintas.total, 3);
    assert.ok(lintas.items.some((x) => x.id === o2.id && x.komunitasId === k2.id));
  });
});
