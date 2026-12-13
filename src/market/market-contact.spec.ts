/** Turunan narahubung komunitas untuk tombol WA Pasar (sama dengan profil komunitas). Berjalan di rumahpilah_test. */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { KomunitasService } from '../komunitas/komunitas.service';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupMarket, createTestPrisma, makeMembership, makeUser, marketKomunitas } from './market-test-support';

let prisma: PrismaService;
let service: KomunitasService;

before(async () => {
  prisma = await createTestPrisma();
  // Hanya `prisma` yang dipakai getNarahubung; dependensi lain tidak disentuh.
  service = Object.assign(Object.create(KomunitasService.prototype), {
    prisma,
    // assertStillGlobalAdmin: pembatas C18 di setUserMembership (pelaku tes di bawah diperlakukan sebagai admin global).
    authService: { invalidateSessions: async () => undefined, assertStillGlobalAdmin: async () => undefined }
  }) as KomunitasService;
});
after(async () => {
  await cleanupMarket(prisma);
  await prisma.$disconnect();
});

const phone = () => `08199${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}`;

describe('getNarahubung', () => {
  it('tanpa_narahubung_kosong_dan_override_teks_menang', async () => {
    const k = await marketKomunitas(prisma);
    assert.deepEqual(await service.getNarahubung(k.id), { name: null, phone: null });
    assert.deepEqual(await service.getNarahubung(randomUUID()), { name: null, phone: null });
    await prisma.komunitas.update({ where: { id: k.id }, data: { contactName: ' Bu Uji ', contactPhone: ' 0812-1111-2222 ' } });
    assert.deepEqual(await service.getNarahubung(k.id), { name: 'Bu Uji', phone: '0812-1111-2222' });
  });

  it('nomor_anggota_narahubung_hanya_bila_phonePublic_dan_keanggotaan_aktif', async () => {
    const k = await marketKomunitas(prisma);
    const user = await makeUser(prisma);
    const number = phone();
    await prisma.user.update({ where: { id: user.id }, data: { phone: number, phonePublic: false } });
    const m = await makeMembership(prisma, user.id, k.id, 'PENGURUS');
    await prisma.komunitas.update({ where: { id: k.id }, data: { contactMembershipId: m.id } });
    const hidden = await service.getNarahubung(k.id);
    assert.equal(hidden.name, user.name);
    assert.equal(hidden.phone, null, 'nomor pribadi tidak dibuka tanpa persetujuan (phonePublic)');
    await prisma.user.update({ where: { id: user.id }, data: { phonePublic: true } });
    assert.equal((await service.getNarahubung(k.id)).phone, number);
    await prisma.komunitasMembership.update({ where: { id: m.id }, data: { status: 'INACTIVE' } });
    assert.deepEqual(await service.getNarahubung(k.id), { name: null, phone: null }, 'narahubung nonaktif tidak bocor');
  });
});

describe('keanggotaan dengan pesanan Pasar tidak bisa dihapus keras', () => {
  it('removeMember_menolak_dengan_400_bukan_galat_FK_500_dan_tanpa_pesanan_tetap_bisa_dihapus', async () => {
    const k = await marketKomunitas(prisma);
    const buyer = await makeUser(prisma);
    const m = await makeMembership(prisma, buyer.id, k.id, 'ANGGOTA');
    const product = await prisma.marketProduct.create({
      data: { komunitasId: k.id, name: 'Produk hapus', unit: 'pcs', price: 1000, stock: 5, status: 'ACTIVE' }
    });
    await prisma.marketOrder.create({
      data: {
        komunitasId: k.id,
        orderNumber: 'PSN-0000-0001',
        buyerMembershipId: m.id,
        buyerName: 'Uji',
        idempotencyKey: randomUUID(),
        totalAmount: 1000,
        lines: { create: [{ productId: product.id, productName: product.name, unit: 'pcs', unitPrice: 1000, qty: 1, subtotal: 1000 }] }
      }
    });
    await assert.rejects(service.removeMember(k.id, m.id), BadRequestException);
    assert.ok(await prisma.komunitasMembership.findUnique({ where: { id: m.id } }), 'keanggotaan tetap ada');
    const free = await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'ANGGOTA');
    await service.removeMember(k.id, free.id);
    assert.equal(await prisma.komunitasMembership.findUnique({ where: { id: free.id } }), null, 'tanpa riwayat: dihapus');
  });

  it('setUserMembership_menonaktifkan_bukan_menghapus_pembeli_Pasar_saat_dilepas_dari_komunitas', async () => {
    const k = await marketKomunitas(prisma);
    const buyer = await makeUser(prisma);
    const admin = await makeUser(prisma);
    const m = await makeMembership(prisma, buyer.id, k.id, 'ANGGOTA');
    const product = await prisma.marketProduct.create({
      data: { komunitasId: k.id, name: 'Produk pindah', unit: 'pcs', price: 1000, stock: 5, status: 'ACTIVE' }
    });
    await prisma.marketOrder.create({
      data: {
        komunitasId: k.id,
        orderNumber: 'PSN-0000-0002',
        buyerMembershipId: m.id,
        buyerName: 'Uji',
        idempotencyKey: randomUUID(),
        totalAmount: 1000,
        lines: { create: [{ productId: product.id, productName: product.name, unit: 'pcs', unitPrice: 1000, qty: 1, subtotal: 1000 }] }
      }
    });
    await service.setUserMembership(buyer.id, null, null, admin.id); // lepas dari komunitas: tidak boleh galat FK 500
    const after = await prisma.komunitasMembership.findUnique({ where: { id: m.id } });
    assert.ok(after, 'keanggotaan tetap ada (riwayat pesanan)');
    assert.equal(after.status, 'INACTIVE');
  });
});
