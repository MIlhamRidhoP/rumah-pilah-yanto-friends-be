/**
 * Tes penanda anggota lama/baru untuk syarat tarik tabungan (PATCH komunitas/:id/members/:membershipId/withdraw-exempt).
 * Berjalan di rumahpilah_test. Jalankan: pnpm test:savings
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ForbiddenException, NotFoundException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { PrismaService } from '../prisma/prisma.service';
import { KomunitasRoleGuard } from '../common/guards/komunitas-role.guard';
import { KomunitasController } from './komunitas.controller';
import { authUser, cleanupFixtures, createTestPrisma, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { KomunitasService } from './komunitas.service';

let prisma: PrismaService;
let service: KomunitasService;
const membershipIds: string[] = [];

async function member(komunitasId: string, role: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA') {
  const user = await makeUser(prisma);
  const m = await makeMembership(prisma, user.id, komunitasId, role);
  membershipIds.push(m.id);
  return { user, m, auth: authUser(user.id, [{ membershipId: m.id, komunitasId, role }]) };
}

describe('KomunitasService.updateMemberWithdrawExempt', () => {
  before(async () => {
    prisma = await createTestPrisma();
    service = new KomunitasService(prisma, null as never, null as never, null as never);
  });
  after(async () => {
    await prisma.auditLog.deleteMany({ where: { entityType: 'KomunitasMembership', entityId: { in: membershipIds } } });
    await cleanupFixtures(prisma);
    await prisma.$disconnect();
  });

  it('pengurus_menandai_anggota_lama_dan_baru_tercatat_audit', async () => {
    const k = await makeKomunitas(prisma, 12);
    const pengurus = await member(k.id, 'PENGURUS');
    const anggota = await member(k.id, 'ANGGOTA');
    assert.equal(anggota.m.withdrawExempt, false, 'keanggotaan baru bawaannya anggota baru');

    const on = await service.updateMemberWithdrawExempt(k.id, anggota.m.id, { exempt: true }, pengurus.auth);
    assert.deepEqual(on, { membershipId: anggota.m.id, withdrawExempt: true, changed: true });
    assert.equal((await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: anggota.m.id } })).withdrawExempt, true);

    const same = await service.updateMemberWithdrawExempt(k.id, anggota.m.id, { exempt: true }, pengurus.auth);
    assert.equal(same.changed, false);
    await service.updateMemberWithdrawExempt(k.id, anggota.m.id, { exempt: false }, pengurus.auth);
    const logs = await prisma.auditLog.findMany({
      where: { entityType: 'KomunitasMembership', entityId: anggota.m.id, action: 'KOMUNITAS_MEMBER_WITHDRAW_EXEMPT_CHANGED' },
      orderBy: { createdAt: 'asc' }
    });
    assert.equal(logs.length, 2, 'nilai sama tidak menulis log');
    assert.equal(logs[0].actorId, pengurus.user.id);
    assert.equal(logs[0].komunitasId, k.id);
  });

  it('anggota_biasa_dan_petugas_ditolak_403', async () => {
    const k = await makeKomunitas(prisma, 12);
    const anggota = await member(k.id, 'ANGGOTA');
    const peer = await member(k.id, 'ANGGOTA');
    const petugas = await member(k.id, 'PETUGAS');
    for (const who of [anggota, peer, petugas]) {
      await assert.rejects(service.updateMemberWithdrawExempt(k.id, peer.m.id, { exempt: true }, who.auth), ForbiddenException);
    }
    assert.equal((await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: peer.m.id } })).withdrawExempt, false);
  });

  it('guard_menolak_anggota_biasa_di_rute_patch', async () => {
    const k = await makeKomunitas(prisma, 12);
    const anggota = await member(k.id, 'ANGGOTA');
    const pengurus = await member(k.id, 'PENGURUS');
    const guard = new KomunitasRoleGuard(new Reflector(), prisma);
    const ctx = (user: unknown) =>
      ({
        getHandler: () => KomunitasController.prototype.updateMemberWithdrawExempt,
        getClass: () => KomunitasController,
        switchToHttp: () => ({ getRequest: () => ({ user, params: { komunitasId: k.id }, body: {} }) })
      }) as unknown as ExecutionContext;
    await assert.rejects(
      Promise.resolve().then(() => guard.canActivate(ctx(anggota.auth))),
      ForbiddenException
    );
    assert.equal(await guard.canActivate(ctx(pengurus.auth)), true);
  });

  it('pengurus_tidak_bisa_mengubah_miliknya_sendiri', async () => {
    const k = await makeKomunitas(prisma, 12);
    const pengurus = await member(k.id, 'PENGURUS');
    await assert.rejects(service.updateMemberWithdrawExempt(k.id, pengurus.m.id, { exempt: true }, pengurus.auth), /milik Anda sendiri/);
    // Keanggotaan ANGGOTA milik orang yang sama juga milik sendiri.
    const own = await makeMembership(prisma, pengurus.user.id, k.id, 'ANGGOTA');
    membershipIds.push(own.id);
    await assert.rejects(service.updateMemberWithdrawExempt(k.id, own.id, { exempt: true }, pengurus.auth), /milik Anda sendiri/);
    assert.equal((await prisma.komunitasMembership.findUniqueOrThrow({ where: { id: own.id } })).withdrawExempt, false);
  });

  it('pengurus_komunitas_lain_dan_keanggotaan_komunitas_lain_ditolak', async () => {
    const k = await makeKomunitas(prisma, 12);
    const other = await makeKomunitas(prisma, 12);
    const anggota = await member(k.id, 'ANGGOTA');
    const foreign = await member(other.id, 'PENGURUS');
    await assert.rejects(service.updateMemberWithdrawExempt(k.id, anggota.m.id, { exempt: true }, foreign.auth), ForbiddenException);
    const pengurus = await member(k.id, 'PENGURUS');
    const foreignMember = await member(other.id, 'ANGGOTA');
    await assert.rejects(service.updateMemberWithdrawExempt(k.id, foreignMember.m.id, { exempt: true }, pengurus.auth), NotFoundException);
  });

  it('default_komunitas_baru_12', async () => {
    const s = Math.random().toString(36).slice(2, 8);
    const k = await prisma.komunitas.create({
      data: { name: `Uji ${s}`, slug: `uji-bawaan-${s}`, kecamatan: 'Uji', kelurahan: 'Uji', address: 'Alamat uji' }
    });
    try {
      assert.equal(k.withdrawMinDeposits, 12);
    } finally {
      await prisma.komunitas.delete({ where: { id: k.id } });
    }
  });
});
