/**
 * Penolakan akses: anggota tidak boleh menukar hadiah atau membaca riwayat penukaran memakai keanggotaan milik orang lain
 * (RewardsService.assertOwnership). Hanya tes, tanpa perubahan perilaku. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:hadiah-akses
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { ForbiddenException } from '@nestjs/common';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { RewardsService } from './rewards.service';

let prisma: PrismaService;
let wallet: PointsWalletService;
let service: RewardsService;
const membershipIds: string[] = [];
const rewardIds: string[] = [];

before(async () => {
  prisma = await createTestPrisma();
  wallet = new PointsWalletService(prisma);
  service = new RewardsService(prisma, wallet, { notify: async () => undefined } as never);
});
after(async () => {
  await prisma.pointsLedgerEntry.deleteMany({ where: { membershipId: { in: membershipIds } } });
  await prisma.rewardRedemption.deleteMany({ where: { rewardId: { in: rewardIds } } });
  await prisma.rewardCatalogItem.deleteMany({ where: { id: { in: rewardIds } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function anggota(points: number) {
  const k = await makeKomunitas(prisma);
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, k.id, 'ANGGOTA');
  membershipIds.push(m.id);
  if (points > 0) await wallet.awardPoints(m.id, points, 'Saldo awal uji');
  return { m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId: k.id, role: 'ANGGOTA' }]) };
}

describe('hadiah milik orang lain', () => {
  it('redeem_dengan_membershipId_orang_lain_ditolak_403_tanpa_efek', async () => {
    const korban = await anggota(5_000);
    const penyerang = await anggota(0);
    const r = await prisma.rewardCatalogItem.create({
      data: { name: `Hadiah uji ${randomUUID().slice(0, 6)}`, category: 'VOUCHER', costPoints: 800, stock: 3 }
    });
    rewardIds.push(r.id);

    await assert.rejects(
      () => service.redeem(r.id, korban.m.id, penyerang.auth),
      (e: unknown) => e instanceof ForbiddenException && e.message === 'Anda tidak memiliki akses ke membership ini'
    );
    assert.equal((await wallet.getBalance(korban.m.id)).balance, 5_000, 'poin korban utuh');
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: r.id } })).stock, 3, 'stok utuh');
    assert.equal(await prisma.rewardRedemption.count({ where: { rewardId: r.id } }), 0);
  });

  it('riwayat_penukaran_orang_lain_ditolak_403_sedangkan_milik_sendiri_boleh', async () => {
    const korban = await anggota(5_000);
    const penyerang = await anggota(0);
    await assert.rejects(() => service.findRedemptions(korban.m.id, penyerang.auth), ForbiddenException);
    const milikSendiri = await service.findRedemptions(korban.m.id, korban.auth);
    assert.equal(milikSendiri.total, 0);
  });
});
