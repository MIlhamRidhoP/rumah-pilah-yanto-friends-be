/**
 * PWA Anggota 1.0 (Peringkat): papan komunitas dapat diurutkan menurut POIN sepanjang waktu (`urut=poin`). Tanpa parameter tetap urut berat
 * setoran (perilaku lama, dipakai Admin). `me` = komunitas saya; podium = 3 teratas. Pagar Admin Wilayah tetap. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:peringkat-poin (lewat pembungkus uji).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeDeposit, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { LeaderboardService } from './leaderboard.service';

let prisma: PrismaService;
let board: LeaderboardService;

before(async () => {
  prisma = await createTestPrisma();
  board = new LeaderboardService(prisma);
});
after(async () => {
  await prisma.pointsLedgerEntry.deleteMany({ where: { description: 'Uji peringkat' } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

async function komunitas(points: number, kg: number) {
  const k = await makeKomunitas(prisma);
  await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'APPROVED' } });
  const u = await makeUser(prisma);
  const m = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
  const pu = await makeUser(prisma);
  const pm = await makeMembership(prisma, pu.id, k.id, 'PETUGAS');
  if (points > 0) {
    await prisma.pointsLedgerEntry.create({
      data: { membershipId: m.id, type: 'EARN', points, balanceAfter: points, description: 'Uji peringkat' }
    });
  }
  const d = await makeDeposit(prisma, { komunitasId: k.id, petugasMembershipId: pm.id, anggotaMembershipId: m.id });
  await prisma.wasteTransaction.update({ where: { id: d.id }, data: { totalWeightKg: kg } });
  return { k, m, auth: authUser(u.id, [{ membershipId: m.id, komunitasId: k.id, role: 'ANGGOTA' }]) };
}

const allIds = async (user: ReturnType<typeof authUser>, urut?: 'poin' | 'berat') =>
  (await board.getKomunitasBoard(user, 100, 1, urut)).items.map((i) => i.komunitasId);

describe('peringkat komunitas: urut poin', () => {
  it('urut_poin_berbeda_dari_urut_berat_dan_tanpa_parameter_tetap_berat', async () => {
    // A: poin besar tapi berat kecil; B: poin kecil tapi berat besar; C: di tengah.
    const A = await komunitas(9_000_000, 10);
    const B = await komunitas(8_000_000, 5_000);
    const C = await komunitas(8_500_000, 100);
    const mine = new Set([A.k.id, B.k.id, C.k.id]);
    const viewer = A.auth;

    const poin = (await allIds(viewer, 'poin')).filter((id) => mine.has(id));
    assert.deepEqual(poin, [A.k.id, C.k.id, B.k.id]);
    const berat = (await allIds(viewer, 'berat')).filter((id) => mine.has(id));
    assert.deepEqual(berat, [B.k.id, C.k.id, A.k.id]);
    const bawaan = (await allIds(viewer)).filter((id) => mine.has(id));
    assert.deepEqual(bawaan, berat, 'tanpa parameter = perilaku lama');

    const res = await board.getKomunitasBoard(viewer, 100, 1, 'poin');
    assert.equal(res.urut, 'poin');
    assert.equal(res.period, 'all_time');
    const rankA = res.items.find((i) => i.komunitasId === A.k.id);
    assert.equal(rankA?.totalPoints, 9_000_000);
    // Peringkat berurutan 1..n menurut urutan yang dipakai.
    assert.deepEqual(
      res.items.map((i) => i.rank),
      res.items.map((_, idx) => idx + 1)
    );
    // Posisi saya = komunitas saya, dengan peringkat yang sama dengan barisnya.
    assert.equal(res.me?.komunitasId, A.k.id);
    assert.equal(res.me?.rank, rankA?.rank);
    // Podium = 3 teratas (poin menurun).
    const podium = res.items.slice(0, 3).map((i) => i.totalPoints);
    assert.deepEqual(
      podium,
      [...podium].sort((x, y) => y - x)
    );
  });

  it('seri_poin_dipecah_berat_lalu_nama', async () => {
    const X = await komunitas(7_777_777, 1);
    const Y = await komunitas(7_777_777, 2);
    const ids = (await allIds(X.auth, 'poin')).filter((id) => id === X.k.id || id === Y.k.id);
    assert.deepEqual(ids, [Y.k.id, X.k.id]);
  });

  it('pagar_admin_wilayah_tetap_pada_urut_poin', async () => {
    const dalam = await komunitas(100, 1); // kecamatan 'Uji'
    const sa = await makeUser(prisma);
    await prisma.globalRoleAssignment.create({ data: { userId: sa.id, role: 'REGIONAL_ADMIN', regionScope: 'Wilayah Lain' } });
    const luar = authUser(sa.id, [], 'REGIONAL_ADMIN');
    assert.ok(!(await allIds(luar, 'poin')).includes(dalam.k.id));
    const sb = await makeUser(prisma);
    await prisma.globalRoleAssignment.create({ data: { userId: sb.id, role: 'REGIONAL_ADMIN', regionScope: 'Uji' } });
    const sewilayah = authUser(sb.id, [], 'REGIONAL_ADMIN');
    assert.ok((await allIds(sewilayah, 'poin')).includes(dalam.k.id));
    const sc = await makeUser(prisma);
    await prisma.globalRoleAssignment.create({ data: { userId: sc.id, role: 'REGIONAL_ADMIN' } });
    await assert.rejects(board.getKomunitasBoard(authUser(sc.id, [], 'REGIONAL_ADMIN'), 100, 1, 'poin'), ForbiddenException);
  });
});
