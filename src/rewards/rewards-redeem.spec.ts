/**
 * PERBAIKAN-2 (B01): tukar poin atomik. Pengurangan stok bersyarat dan pemotongan poin terjadi dalam satu $transaction, jadi
 * permintaan serentak pada stok terbatas tidak membuat stok minus dan poin hanya terpotong untuk penukaran yang benar-benar tercatat.
 * Berjalan di rumahpilah_test.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { PointsWalletService } from '../points-wallet/points-wallet.service';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { RewardsService } from './rewards.service';

let prisma: PrismaService;
let wallet: PointsWalletService;
let service: RewardsService;
const rewardIds: string[] = [];
const membershipIds: string[] = [];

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

async function reward(stock: number | null, costPoints = 800) {
  const r = await prisma.rewardCatalogItem.create({
    data: { name: `Hadiah uji ${randomUUID().slice(0, 6)}`, category: 'VOUCHER', costPoints, stock }
  });
  rewardIds.push(r.id);
  return r;
}

const balanceOf = async (membershipId: string) => (await wallet.getBalance(membershipId)).balance;

describe('B01: tukar poin atomik', () => {
  it('lima_permintaan_serentak_pada_stok_1_hanya_satu_yang_berhasil', async () => {
    const { m, auth } = await anggota(10_000);
    const r = await reward(1, 800);

    const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.redeem(r.id, m.id, auth)));
    const ok = results.filter((x) => x.status === 'fulfilled');
    const failed = results.filter((x): x is PromiseRejectedResult => x.status === 'rejected');

    assert.equal(ok.length, 1, 'tepat satu penukaran berhasil');
    for (const f of failed) {
      assert.ok(f.reason instanceof BadRequestException, `ditolak dengan 400, bukan ${String(f.reason)}`);
      assert.equal((f.reason as BadRequestException).message, 'Stok hadiah habis');
    }
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: r.id } })).stock, 0, 'stok 0, tidak minus');
    assert.equal(await prisma.rewardRedemption.count({ where: { rewardId: r.id } }), 1, 'satu baris penukaran');
    assert.equal(await prisma.pointsLedgerEntry.count({ where: { membershipId: m.id, type: 'REDEEM' } }), 1, 'satu baris REDEEM');
    assert.equal(await balanceOf(m.id), 10_000 - 800, 'poin terpotong sekali');
  });

  it('banyak_anggota_serentak_pada_stok_2_tepat_dua_berhasil', async () => {
    const r = await reward(2, 500);
    const people = await Promise.all(Array.from({ length: 6 }, () => anggota(1_000)));
    const results = await Promise.allSettled(people.map((p) => service.redeem(r.id, p.m.id, p.auth)));

    assert.equal(results.filter((x) => x.status === 'fulfilled').length, 2);
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: r.id } })).stock, 0);
    const balances = await Promise.all(people.map((p) => balanceOf(p.m.id)));
    assert.equal(balances.filter((b) => b === 500).length, 2, 'hanya dua yang terpotong');
    assert.equal(balances.filter((b) => b === 1_000).length, 4, 'yang gagal tidak terpotong');
  });

  it('poin_tidak_cukup_mengembalikan_stok_dan_tidak_mencatat_penukaran', async () => {
    const { m, auth } = await anggota(100);
    const r = await reward(3, 800);
    await assert.rejects(
      service.redeem(r.id, m.id, auth),
      (e: unknown) => e instanceof BadRequestException && e.message === 'Poin tidak cukup'
    );
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: r.id } })).stock, 3, 'stok utuh');
    assert.equal(await prisma.rewardRedemption.count({ where: { rewardId: r.id } }), 0);
    assert.equal(await balanceOf(m.id), 100);
  });

  it('stok_tanpa_batas_serentak_dibatasi_saldo_dan_stok_tetap_null', async () => {
    const { m, auth } = await anggota(2_000);
    const r = await reward(null, 800);
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => service.redeem(r.id, m.id, auth)));
    assert.equal(results.filter((x) => x.status === 'fulfilled').length, 2, 'saldo 2.000 cukup untuk dua kali 800');
    assert.equal(await balanceOf(m.id), 400);
    assert.equal(await prisma.rewardRedemption.count({ where: { rewardId: r.id } }), 2);
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: r.id } })).stock, null);
  });

  it('penukaran_berhasil_tercatat_lengkap_dan_ledger_terhubung_ke_penukaran', async () => {
    const { m, auth } = await anggota(1_000);
    const r = await reward(5, 300);
    const result = await service.redeem(r.id, m.id, auth);
    assert.equal(result.balanceAfter, 700);
    assert.equal(result.pointsSpent, 300);
    assert.equal(result.status, 'PENDING');
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: r.id } })).stock, 4);
    const entry = await prisma.pointsLedgerEntry.findFirstOrThrow({ where: { membershipId: m.id, type: 'REDEEM' } });
    assert.equal(entry.redemptionId, result.redemptionId);
    assert.equal(entry.balanceAfter, 700);
  });

  it('hadiah_nonaktif_kedaluwarsa_atau_stok_0_ditolak_tanpa_memotong_poin', async () => {
    const { m, auth } = await anggota(1_000);
    const inactive = await reward(5, 100);
    await prisma.rewardCatalogItem.update({ where: { id: inactive.id }, data: { isActive: false } });
    const expired = await reward(5, 100);
    await prisma.rewardCatalogItem.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 60_000) } });
    const empty = await reward(0, 100);

    await assert.rejects(service.redeem(inactive.id, m.id, auth), /Hadiah sedang tidak aktif/);
    await assert.rejects(service.redeem(expired.id, m.id, auth), /Hadiah sudah kedaluwarsa/);
    await assert.rejects(service.redeem(empty.id, m.id, auth), /Stok hadiah habis/);
    assert.equal(await balanceOf(m.id), 1_000);
    assert.equal((await prisma.rewardCatalogItem.findUniqueOrThrow({ where: { id: empty.id } })).stock, 0);
  });
});
