/**
 * Tes Task 5 (PR 2): pengaturan syarat setor penarikan. Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:savings
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { PrismaService } from '../prisma/prisma.service';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { KomunitasService } from './komunitas.service';

let prisma: PrismaService;
let service: KomunitasService;
const komunitasIds: string[] = [];

async function member(komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') {
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  return { user, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}

describe('KomunitasService.updateWithdrawRule (Task 5)', () => {
  before(async () => {
    prisma = await createTestPrisma();
    // updateWithdrawRule hanya memakai prisma.
    service = new KomunitasService(prisma, null as never, null as never, null as never);
  });
  after(async () => {
    await prisma.auditLog.deleteMany({ where: { entityType: 'Komunitas', entityId: { in: komunitasIds } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('rule_hanya_diubah_pengurus_komunitas_itu', async () => {
    const k = await makeKomunitas(prisma, 7);
    komunitasIds.push(k.id);
    const other = await makeKomunitas(prisma, 7);
    komunitasIds.push(other.id);

    const petugas = await member(k.id, 'PETUGAS');
    const anggota = await member(k.id, 'ANGGOTA');
    const foreignPengurus = await member(other.id, 'PENGURUS');
    for (const who of [petugas, anggota, foreignPengurus]) {
      await assert.rejects(service.updateWithdrawRule(k.id, { withdrawMinDeposits: 3 }, who.auth), /Hanya petugas komunitas ini/);
    }
    assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } })).withdrawMinDeposits, 7, 'nilai tidak berubah');

    const pengurus = await member(k.id, 'PENGURUS');
    const ok = await service.updateWithdrawRule(k.id, { withdrawMinDeposits: 3 }, pengurus.auth);
    assert.equal(ok.withdrawMinDeposits, 3);
    assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } })).withdrawMinDeposits, 3);
    // 0 = tanpa syarat juga sah.
    await service.updateWithdrawRule(k.id, { withdrawMinDeposits: 0 }, pengurus.auth);
    assert.equal((await prisma.komunitas.findUniqueOrThrow({ where: { id: k.id } })).withdrawMinDeposits, 0);
  });

  it('rule_tercatat_di_audit_log', async () => {
    const k = await makeKomunitas(prisma, 7);
    komunitasIds.push(k.id);
    const pengurus = await member(k.id, 'PENGURUS');
    await service.updateWithdrawRule(k.id, { withdrawMinDeposits: 4 }, pengurus.auth);
    const logs = await prisma.auditLog.findMany({
      where: { entityType: 'Komunitas', entityId: k.id, action: 'KOMUNITAS_WITHDRAW_RULE_CHANGED' }
    });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].actorId, pengurus.user.id);
    assert.deepEqual(logs[0].diff, { from: 7, to: 4 });
    // Nilai yang sama tidak menulis log baru.
    const same = await service.updateWithdrawRule(k.id, { withdrawMinDeposits: 4 }, pengurus.auth);
    assert.equal(same.changed, false);
    assert.equal(
      await prisma.auditLog.count({ where: { entityType: 'Komunitas', entityId: k.id, action: 'KOMUNITAS_WITHDRAW_RULE_CHANGED' } }),
      1
    );
  });
});
