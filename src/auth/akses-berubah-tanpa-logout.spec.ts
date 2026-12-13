/**
 * Perubahan peran/keanggotaan tidak lagi memaksa keluar (tokenVersion tetap), tetapi akses yang dicabut tetap langsung hilang karena
 * JwtStrategy membaca ulang peran dan keanggotaan dari DB di setiap request. Urusan keamanan akun (suspend, reset sandi) tetap memaksa
 * keluar. Berjalan di rumahpilah_test.
 * Jalankan: pnpm exec tsx --test src/auth/akses-berubah-tanpa-logout.spec.ts
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { KomunitasService } from '../komunitas/komunitas.service';
import { UsersService } from '../users/users.service';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';

let prisma: PrismaService;
let auth: AuthService;
let komunitas: KomunitasService;
let users: UsersService;
let strategy: JwtStrategy;

async function tokenVersion(userId: string) {
  return (await prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { tokenVersion: true } })).tokenVersion;
}

async function approvedKomunitas() {
  const k = await makeKomunitas(prisma);
  return prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'APPROVED', verifiedAt: new Date() } });
}

async function makeAdmin(role: 'SUPER_ADMIN' | 'REGIONAL_ADMIN') {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role } });
  return u;
}

/** Token lama (tokenVersion saat ini) masih diterima, dan AuthUser yang dihasilkan memuat akses terbaru dari DB. */
async function validateWithCurrentToken(userId: string) {
  return strategy.validate({ sub: userId, tokenVersion: await tokenVersion(userId), user: null as never });
}

before(async () => {
  prisma = await createTestPrisma();
  auth = new AuthService(prisma, null as never, null as never, null as never, null as never);
  komunitas = new KomunitasService(prisma, auth, null as never, null as never);
  users = new UsersService(prisma, auth);
  strategy = new JwtStrategy(fakeConfig({ JWT_ACCESS_SECRET: 'rahasia-uji' }) as never, prisma);
});

after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('perubahan akses tanpa logout', () => {
  it('keanggotaan_dinonaktifkan_sesi_tetap_akses_hilang', async () => {
    const k = await approvedKomunitas();
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, k.id, 'PETUGAS');
    await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'PETUGAS'); // bukan petugas terakhir
    const v = await tokenVersion(u.id);

    await komunitas.updateMemberStatus(k.id, m.id, { status: 'INACTIVE', reason: 'Uji' } as never);

    assert.equal(await tokenVersion(u.id), v, 'tidak dipaksa keluar');
    const me = await validateWithCurrentToken(u.id);
    assert.equal(
      me.memberships.some((x) => x.komunitasId === k.id),
      false,
      'akses Petugas langsung hilang'
    );
  });

  it('dikeluarkan_dari_komunitas_sesi_tetap_akses_hilang', async () => {
    const k = await approvedKomunitas();
    const u = await makeUser(prisma);
    const m = await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
    const v = await tokenVersion(u.id);

    await komunitas.removeMember(k.id, m.id);

    assert.equal(await tokenVersion(u.id), v, 'tidak dipaksa keluar');
    const me = await validateWithCurrentToken(u.id);
    assert.equal(
      me.memberships.some((x) => x.komunitasId === k.id),
      false
    );
  });

  it('admin_memindah_peran_sesi_tetap_peran_baru_berlaku', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    const k = await approvedKomunitas();
    const u = await makeUser(prisma);
    await makeMembership(prisma, u.id, k.id, 'ANGGOTA');
    const v = await tokenVersion(u.id);

    await komunitas.setUserMembership(u.id, k.id, 'PETUGAS', actor.id);

    assert.equal(await tokenVersion(u.id), v, 'tidak dipaksa keluar');
    const me = await validateWithCurrentToken(u.id);
    // Petugas tetap memegang keanggotaan ANGGOTA-nya (desain setUserMembership); yang diuji: peran baru berlaku tanpa login ulang.
    const roles: string[] = me.memberships.filter((x) => x.komunitasId === k.id).map((x) => x.role);
    assert.ok(roles.includes('PETUGAS'), `peran baru berlaku: ${roles.join(',')}`);
  });

  it('admin_mencabut_keanggotaan_sesi_tetap_akses_hilang', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    const k = await approvedKomunitas();
    const u = await makeUser(prisma);
    await makeMembership(prisma, u.id, k.id, 'PETUGAS');
    await makeMembership(prisma, (await makeUser(prisma)).id, k.id, 'PETUGAS'); // bukan petugas terakhir
    const v = await tokenVersion(u.id);

    await komunitas.setUserMembership(u.id, null, null, actor.id);

    assert.equal(await tokenVersion(u.id), v, 'tidak dipaksa keluar');
    const me = await validateWithCurrentToken(u.id);
    assert.equal(me.memberships.length, 0);
  });

  it('peran_admin_dicabut_sesi_tetap_peran_admin_hilang', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    const target = await makeAdmin('REGIONAL_ADMIN');
    const v = await tokenVersion(target.id);

    await users.revokeGlobalRole(target.id, 'REGIONAL_ADMIN', actor.id);

    assert.equal(await tokenVersion(target.id), v, 'tidak dipaksa keluar');
    const me = await validateWithCurrentToken(target.id);
    assert.equal(me.globalRole ?? null, null, 'peran admin langsung hilang');
  });
});

describe('urusan keamanan akun tetap memaksa keluar', () => {
  it('akun_disuspend_token_lama_ditolak', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    const u = await makeUser(prisma);
    const v = await tokenVersion(u.id);

    await users.updateStatus(u.id, 'SUSPENDED', actor.id);

    assert.equal(await tokenVersion(u.id), v + 1);
    await assert.rejects(strategy.validate({ sub: u.id, tokenVersion: v, user: null as never }), UnauthorizedException);
  });

  it('sandi_direset_admin_token_lama_ditolak', async () => {
    const actor = await makeAdmin('SUPER_ADMIN');
    const u = await makeUser(prisma);
    const v = await tokenVersion(u.id);

    await users.resetPassword(u.id, actor.id, 'SandiBaru#2026x');

    assert.equal(await tokenVersion(u.id), v + 1);
    await assert.rejects(strategy.validate({ sub: u.id, tokenVersion: v, user: null as never }), UnauthorizedException);
  });
});
