/**
 * PERBAIKAN-13 (sisir akhir): B28 detail event hanya untuk admin, D13 hanya penerima yang menyetujui tautan antar-komunitas, C10 stok
 * hadiah tidak menimpa penukaran bersamaan + AuditLog CRUD hadiah, C09 harga katalog sama tidak menulis riwayat, C14 ekspor pengguna
 * lengkap + AuditLog dan pageSize /users dibatasi, UY09 narahubung bisa dikosongkan. Berjalan di rumahpilah_test.
 * Jalankan: pnpm exec tsx --test src/common/sisir-akhir.spec.ts
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException, ConflictException, ForbiddenException, ValidationPipe } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { validationExceptionFactory } from './validation-messages';
import { EventsService } from '../events/events.service';
import { PointRulesService } from '../point-rules/point-rules.service';
import { KomunitasService } from '../komunitas/komunitas.service';
import { UpdateKomunitasDto } from '../komunitas/dto/update-komunitas.dto';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { RewardsService } from '../rewards/rewards.service';
import { UsersService } from '../users/users.service';
import { ListUsersQueryDto } from '../users/dto/list-users-query.dto';
import { WasteCatalogService } from '../waste-catalog/waste-catalog.service';
import {
  authUser,
  cleanupFixtures,
  createTestPrisma,
  makeCatalogItem,
  makeKomunitas,
  makeMembership,
  makeUser
} from '../savings/test-support';

let prisma: PrismaService;
let komunitas: KomunitasService;
let rewards: RewardsService;
let users: UsersService;
let catalog: WasteCatalogService;
const rewardIds: string[] = [];

const pipe = new ValidationPipe({
  whitelist: true,
  transform: true,
  forbidNonWhitelisted: false,
  exceptionFactory: validationExceptionFactory
});

before(async () => {
  prisma = await createTestPrisma();
  catalog = new WasteCatalogService(prisma);
  komunitas = new KomunitasService(prisma, null as never, { notify: async () => undefined } as never, catalog);
  rewards = new RewardsService(prisma, new PointsWalletService(prisma), { notify: async () => undefined } as never);
  users = new UsersService(prisma, null as never);
});
after(async () => {
  await prisma.auditLog.deleteMany({ where: { entityType: 'RewardCatalogItem', entityId: { in: rewardIds } } });
  await prisma.rewardCatalogItem.deleteMany({ where: { id: { in: rewardIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('B28 + No. 37: GET /events/:id hanya admin atau pengurus (dibatasi komunitasnya)', () => {
  it('anggota_ditolak_403_pengurus_hanya_lihat_komunitasnya_dan_admin_lihat_semua', async () => {
    const eventsSvc = new EventsService(prisma, new EventEmitter2(), new PointRulesService(prisma));
    const kA = await makeKomunitas(prisma);
    const kB = await makeKomunitas(prisma);
    const pengurusA = await makeUser(prisma);
    const pmA = await makeMembership(prisma, pengurusA.id, kA.id, 'PENGURUS');
    const a1 = await makeUser(prisma);
    const mA = await makeMembership(prisma, a1.id, kA.id, 'ANGGOTA');
    const a2 = await makeUser(prisma);
    const mB = await makeMembership(prisma, a2.id, kB.id, 'ANGGOTA');
    const ev = await prisma.event.create({
      data: { title: 'Event Uji B28', description: 'Uji akses', startsAt: new Date(Date.now() + 86_400_000), pointsReward: 10 }
    });
    try {
      await prisma.eventParticipant.createMany({
        data: [
          { eventId: ev.id, membershipId: mA.id },
          { eventId: ev.id, membershipId: mB.id }
        ]
      });
      // Anggota biasa tetap ditolak 403.
      await assert.rejects(
        eventsSvc.findOne(ev.id, authUser(a1.id, [{ membershipId: mA.id, komunitasId: kA.id, role: 'ANGGOTA' }])),
        ForbiddenException
      );
      // Pengurus kA hanya melihat peserta dari kA (bukan kB).
      const forPengurus = await eventsSvc.findOne(
        ev.id,
        authUser(pengurusA.id, [{ membershipId: pmA.id, komunitasId: kA.id, role: 'PENGURUS' }])
      );
      assert.deepEqual(
        forPengurus.participants.map((p) => p.membershipId),
        [mA.id]
      );
      // Admin global melihat seluruh peserta.
      const forAdmin = await eventsSvc.findOne(ev.id, { ...authUser(pengurusA.id, []), globalRole: 'SUPER_ADMIN' } as never);
      assert.equal(forAdmin.participants.length, 2);
    } finally {
      await prisma.event.delete({ where: { id: ev.id } });
    }
  });
});

describe('D13: tautan antar-komunitas hanya disetujui penerima', () => {
  async function pendingLink() {
    const a = await makeKomunitas(prisma);
    const b = await makeKomunitas(prisma);
    const link = await komunitas.createLink(a.id, { linkedKomunitasId: b.id } as never);
    assert.equal(link.status, 'PENDING');
    return { a, b, link };
  }

  it('pengaju_tidak_bisa_menyetujui_sendiri', async () => {
    const { a, link } = await pendingLink();
    await assert.rejects(komunitas.updateLink(a.id, link.id, { status: 'CONNECTED' }), ForbiddenException);
    const row = await prisma.communityLink.findUnique({ where: { id: link.id } });
    assert.equal(row?.status, 'PENDING');
  });

  it('penerima_bisa_menyetujui', async () => {
    const { b, link } = await pendingLink();
    const updated = await komunitas.updateLink(b.id, link.id, { status: 'CONNECTED' });
    assert.equal(updated.status, 'CONNECTED');
  });
});

describe('C10: stok hadiah dan AuditLog CRUD hadiah', () => {
  async function admin() {
    const u = await makeUser(prisma);
    return u.id;
  }
  async function reward(stock: number | null) {
    const r = await prisma.rewardCatalogItem.create({
      data: { name: `Hadiah uji ${randomUUID().slice(0, 6)}`, category: 'VOUCHER', costPoints: 100, stock }
    });
    rewardIds.push(r.id);
    return r;
  }
  const auditOf = (entityId: string, action: string) =>
    prisma.auditLog.findMany({ where: { entityType: 'RewardCatalogItem', entityId, action } });

  it('stok_diubah_saat_stokBefore_sama_dengan_stok_sekarang_dan_dicatat_AuditLog', async () => {
    const actor = await admin();
    const r = await reward(5);
    const updated = await rewards.update(r.id, { stock: 10, stockBefore: 5 }, actor);
    assert.equal(updated.stock, 10);
    const logs = await auditOf(r.id, 'REWARD_UPDATED');
    assert.equal(logs.length, 1);
    assert.equal(logs[0].actorId, actor);
  });

  it('stokBefore_basi_karena_penukaran_bersamaan_ditolak_409_dan_stok_tidak_ditimpa', async () => {
    const actor = await admin();
    const r = await reward(5);
    await prisma.rewardCatalogItem.update({ where: { id: r.id }, data: { stock: { decrement: 1 } } }); // penukaran bersamaan
    await assert.rejects(rewards.update(r.id, { stock: 10, stockBefore: 5 }, actor), ConflictException);
    const row = await prisma.rewardCatalogItem.findUnique({ where: { id: r.id } });
    assert.equal(row?.stock, 4);
  });

  it('stok_tidak_disentuh_admin_tidak_menimpa_pengurangan_bersamaan', async () => {
    const actor = await admin();
    const r = await reward(5);
    await prisma.rewardCatalogItem.update({ where: { id: r.id }, data: { stock: { decrement: 1 } } });
    const updated = await rewards.update(r.id, { name: 'Nama baru uji', stock: 5, stockBefore: 5 }, actor);
    assert.equal(updated.name, 'Nama baru uji');
    assert.equal(updated.stock, 4);
  });

  it('create_dan_remove_dicatat_AuditLog', async () => {
    const actor = await admin();
    const created = await rewards.create(
      { name: `Hadiah uji ${randomUUID().slice(0, 6)}`, category: 'VOUCHER', costPoints: 50 } as never,
      actor
    );
    rewardIds.push(created.id);
    assert.equal((await auditOf(created.id, 'REWARD_CREATED')).length, 1);
    await rewards.remove(created.id, actor);
    assert.equal((await auditOf(created.id, 'REWARD_DELETED')).length, 1);
  });
});

// Admin A3 (disengaja): Admin global wajib menyertakan alasan saat mengubah harga katalog komunitas.
describe('C09: ubah harga katalog dengan harga sama tidak menulis riwayat', () => {
  it('harga_sama_tanpa_riwayat_harga_beda_dengan_riwayat', async () => {
    const k = await makeKomunitas(prisma);
    const u = await makeUser(prisma);
    const actor = authUser(u.id, [], 'SUPER_ADMIN');
    const item = await makeCatalogItem(prisma, { komunitasId: k.id, currentPrice: 2500 });
    await catalog.updatePrice(item.id, { price: 2500, reason: 'Uji harga sama' }, actor);
    assert.equal(await prisma.wasteCatalogPriceHistory.count({ where: { itemId: item.id } }), 0);
    await catalog.updatePrice(item.id, { price: 3000, reason: 'Uji harga beda' }, actor);
    assert.equal(await prisma.wasteCatalogPriceHistory.count({ where: { itemId: item.id } }), 1);
  });
});

describe('C14: ekspor pengguna lengkap dan tercatat; pageSize /users dibatasi', () => {
  it('pageSize_lebih_dari_100_ditolak', async () => {
    await assert.rejects(pipe.transform({ pageSize: '1000' }, { type: 'query', metatype: ListUsersQueryDto }), BadRequestException);
    await pipe.transform({ pageSize: '100' }, { type: 'query', metatype: ListUsersQueryDto });
  });

  it('exportAll_mengembalikan_semua_yang_cocok_dan_menulis_AuditLog', async () => {
    const actor = await makeUser(prisma);
    const tag = `ekspor${randomUUID().slice(0, 6)}`;
    for (let i = 0; i < 3; i += 1) {
      const u = await makeUser(prisma);
      await prisma.user.update({ where: { id: u.id }, data: { name: `${tag} ${i}` } });
    }
    const result = await users.exportAll({ search: tag }, actor.id, 2);
    assert.equal(result.items.length, 3, 'tidak terpotong di ukuran batch');
    assert.equal(result.total, 3);
    const logs = await prisma.auditLog.findMany({ where: { actorId: actor.id, action: 'USERS_EXPORTED' } });
    assert.equal(logs.length, 1);
    assert.equal((logs[0].diff as { count?: number }).count, 3);
  });
});

describe('UY09: narahubung bisa dikosongkan (body persis dari form Kelola Pusat)', () => {
  it('contactMembershipId_null_lolos_DTO_dan_tersimpan_null', async () => {
    const k = await makeKomunitas(prisma);
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, k.id, 'PENGURUS');
    await prisma.komunitas.update({ where: { id: k.id }, data: { contactMembershipId: m.id } });
    const body = {
      name: k.name,
      address: k.address,
      description: '',
      contactName: '',
      contactPhone: '081122223333',
      contactMembershipId: null,
      facilities: [],
      lat: null,
      lng: null
    };
    const dto = (await pipe.transform(body, { type: 'body', metatype: UpdateKomunitasDto })) as UpdateKomunitasDto;
    assert.equal(dto.contactMembershipId, null);
    await komunitas.update(k.id, dto, u.id);
    const row = await prisma.komunitas.findUnique({ where: { id: k.id } });
    assert.equal(row?.contactMembershipId, null);
    assert.equal(row?.contactPhone, '081122223333');
  });
});
