/**
 * F2 (PDF Ilham 4.1): Pengurus mencatat pesanan Pasar untuk pembeli yang datang langsung.
 * Menjalankan langsung terhadap rumahpilah_test (DATABASE_URL eksplisit).
 */
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '@green-community/types';
import { KomunitasService } from '../komunitas/komunitas.service';
import { NotificationsService } from '../notifications/notifications.service';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { MarketOrdersService } from './market-orders.service';

let prisma: PrismaService;
let service: MarketOrdersService;
const komunitasIds: string[] = [];

describe('F2 (4.1): Pesanan Pasar langsung oleh Pengurus', () => {
  let k1Id: string;
  let k2Id: string;
  let pengurus1: AuthUser;
  let pengurus1MembershipId: string;
  let petugas1: AuthUser;
  let anggota1: AuthUser;
  let anggota1MembershipId: string;
  let anggotaInactiveMembershipId: string;
  let pengurus2: AuthUser;
  let anggota2MembershipId: string;
  let adminUser: AuthUser;
  let activeProductId: string;
  let draftProductId: string;

  before(async () => {
    prisma = await createTestPrisma();
    const notificationsStub = {
      notify: async () => undefined
    } as unknown as NotificationsService;
    const komunitasStub = {
      getNarahubung: async () => ({ name: 'Pengurus K1', phone: '08123456789' })
    } as unknown as KomunitasService;
    service = new MarketOrdersService(prisma, notificationsStub, komunitasStub);

    const k1 = await makeKomunitas(prisma);
    const k2 = await makeKomunitas(prisma);
    komunitasIds.push(k1.id, k2.id);
    k1Id = k1.id;
    k2Id = k2.id;

    const uPengurus1 = await makeUser(prisma);
    const uPetugas1 = await makeUser(prisma);
    const uAnggota1 = await makeUser(prisma);
    const uAnggotaInactive = await makeUser(prisma);
    const uPengurus2 = await makeUser(prisma);
    const uAnggota2 = await makeUser(prisma);
    const uAdmin = await makeUser(prisma);

    const mPengurus1 = await makeMembership(prisma, uPengurus1.id, k1Id, 'PENGURUS');
    const mPetugas1 = await makeMembership(prisma, uPetugas1.id, k1Id, 'PETUGAS');
    const mAnggota1 = await makeMembership(prisma, uAnggota1.id, k1Id, 'ANGGOTA');
    const mAnggotaInactive = await makeMembership(prisma, uAnggotaInactive.id, k1Id, 'ANGGOTA');
    await prisma.komunitasMembership.update({ where: { id: mAnggotaInactive.id }, data: { status: 'INACTIVE' } });
    const mPengurus2 = await makeMembership(prisma, uPengurus2.id, k2Id, 'PENGURUS');
    const mAnggota2 = await makeMembership(prisma, uAnggota2.id, k2Id, 'ANGGOTA');

    pengurus1MembershipId = mPengurus1.id;
    anggota1MembershipId = mAnggota1.id;
    anggotaInactiveMembershipId = mAnggotaInactive.id;
    anggota2MembershipId = mAnggota2.id;

    pengurus1 = authUser(uPengurus1.id, [{ membershipId: mPengurus1.id, komunitasId: k1Id, role: 'PENGURUS' }]);
    petugas1 = authUser(uPetugas1.id, [{ membershipId: mPetugas1.id, komunitasId: k1Id, role: 'PETUGAS' }]);
    anggota1 = authUser(uAnggota1.id, [{ membershipId: mAnggota1.id, komunitasId: k1Id, role: 'ANGGOTA' }]);
    pengurus2 = authUser(uPengurus2.id, [{ membershipId: mPengurus2.id, komunitasId: k2Id, role: 'PENGURUS' }]);
    adminUser = authUser(uAdmin.id, [], 'SUPER_ADMIN');

    const pActive = await prisma.marketProduct.create({
      data: {
        komunitasId: k1Id,
        name: 'Kompos Organik 5kg',
        category: 'OLAHAN',
        unit: 'karung',
        price: 15000,
        stock: 5,
        status: 'ACTIVE'
      }
    });
    const pDraft = await prisma.marketProduct.create({
      data: {
        komunitasId: k1Id,
        name: 'Tas Daur Ulang Draft',
        category: 'OLAHAN',
        unit: 'pcs',
        price: 25000,
        stock: 3,
        status: 'DRAFT'
      }
    });
    activeProductId = pActive.id;
    draftProductId = pDraft.id;
  });

  after(async () => {
    const orders = await prisma.marketOrder.findMany({ where: { komunitasId: { in: komunitasIds } }, select: { id: true } });
    if (orders.length > 0) {
      await prisma.auditLog.deleteMany({ where: { entityType: 'MarketOrder', entityId: { in: orders.map((o) => o.id) } } });
    }
    await prisma.marketOrderLine.deleteMany({ where: { order: { komunitasId: { in: komunitasIds } } } });
    await prisma.marketOrder.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    await prisma.marketOrderCounter.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    await prisma.marketProduct.deleteMany({ where: { komunitasId: { in: komunitasIds } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('pengurus_mencatat_pesanan_langsung_lewat_insertOrder_idempoten_audit_dan_lanjut_konfirmasi', async () => {
    const key = `direct-${randomUUID().slice(0, 16)}`;
    const created = await service.createDirect(pengurus1, k1Id, {
      buyerMembershipId: anggota1MembershipId,
      items: [{ productId: activeProductId, qty: 2 }],
      note: 'Datang langsung ke pos',
      idempotencyKey: key
    });

    assert.match(created.orderNumber, /^PSN-\d{4}-\d{4}$/);
    assert.equal(created.status, 'PENDING');
    assert.equal(created.totalAmount, 30000);
    assert.equal(created.viewerRole, 'PENGURUS');

    const saved = await prisma.marketOrder.findUniqueOrThrow({ where: { id: created.id } });
    assert.equal(saved.buyerMembershipId, anggota1MembershipId);
    assert.equal(saved.createdByMembershipId, pengurus1MembershipId);
    assert.equal(saved.createdByUserId, pengurus1.id);

    const audit = await prisma.auditLog.findFirst({
      where: { action: 'MARKET_ORDER_CREATED_DIRECT', entityType: 'MarketOrder', entityId: created.id }
    });
    assert.ok(audit, 'AuditLog MARKET_ORDER_CREATED_DIRECT wajib tercatat');
    assert.equal(audit.actorId, pengurus1.id);

    // Idempoten dengan kunci + payload sama -> kembalikan pesanan yang sama
    const replay = await service.createDirect(pengurus1, k1Id, {
      buyerMembershipId: anggota1MembershipId,
      items: [{ productId: activeProductId, qty: 2 }],
      note: 'Datang langsung ke pos',
      idempotencyKey: key
    });
    assert.equal(replay.id, created.id);

    // B5: kunci sama dengan payload beda -> 409 ConflictException
    await assert.rejects(
      () =>
        service.createDirect(pengurus1, k1Id, {
          buyerMembershipId: anggota1MembershipId,
          items: [{ productId: activeProductId, qty: 1 }],
          note: 'Datang langsung ke pos',
          idempotencyKey: key
        }),
      ConflictException
    );

    // Alur lanjutan berjalan normal (PENDING -> CONFIRMED -> COMPLETED)
    const confirmed = await service.changeStatus(pengurus1, created.id, { status: 'CONFIRMED' });
    assert.equal(confirmed.status, 'CONFIRMED');
    const productAfterConfirm = await prisma.marketProduct.findUniqueOrThrow({ where: { id: activeProductId } });
    assert.equal(productAfterConfirm.stock, 3);
    const completed = await service.changeStatus(pengurus1, created.id, { status: 'COMPLETED' });
    assert.equal(completed.status, 'COMPLETED');
  });

  it('admin_global_boleh_mencatat_pesanan_langsung_dan_non_pengurus_ditolak_403', async () => {
    const call = (actor: AuthUser, buyerMembershipId = anggota1MembershipId, qty = 1) =>
      service.createDirect(actor, k1Id, {
        buyerMembershipId,
        items: [{ productId: activeProductId, qty }],
        idempotencyKey: `key-${randomUUID().slice(0, 16)}`
      });

    await assert.rejects(() => call(petugas1), ForbiddenException);
    await assert.rejects(() => call(anggota1), ForbiddenException);
    await assert.rejects(() => call(pengurus2), ForbiddenException);

    const byAdmin = await call(adminUser);
    const saved = await prisma.marketOrder.findUniqueOrThrow({ where: { id: byAdmin.id } });
    assert.equal(saved.createdByUserId, adminUser.id);
    assert.equal(saved.createdByMembershipId, null);
  });

  it('pembeli_tidak_valid_atau_produk_tidak_aktif_atau_stok_kurang_ditolak', async () => {
    const call = (buyerMembershipId: string, productId = activeProductId, qty = 1) =>
      service.createDirect(pengurus1, k1Id, {
        buyerMembershipId,
        items: [{ productId, qty }],
        idempotencyKey: `err-${randomUUID().slice(0, 16)}`
      });

    // Anggota komunitas lain -> 400
    await assert.rejects(() => call(anggota2MembershipId), BadRequestException);
    // Bukan peran ANGGOTA (keanggotaan PENGURUS) -> 400
    await assert.rejects(() => call(pengurus1MembershipId), BadRequestException);
    // Keanggotaan tidak aktif -> 400
    await assert.rejects(() => call(anggotaInactiveMembershipId), BadRequestException);
    // Produk draft -> 409
    await assert.rejects(() => call(anggota1MembershipId, draftProductId, 1), ConflictException);
    // Stok kurang -> 409
    await assert.rejects(() => call(anggota1MembershipId, activeProductId, 99), ConflictException);
  });
});
