/**
 * A1 (Ganti sandi sementara): akun yang sandinya dibuat/disetel orang lain ditandai `mustChangePassword`; selama true, JwtAuthGuard menolak
 * semua endpoint ber-JWT dengan 403 (data.code MUST_CHANGE_PASSWORD) kecuali GET /auth/me, PATCH /auth/change-password, POST /auth/logout
 * (POST /auth/refresh tidak ber-JWT). Berjalan di rumahpilah_test.
 * Jalankan: pnpm test:sandi-sementara
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { hashPassword } from '@green-community/database';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { KomunitasService } from '../komunitas/komunitas.service';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeUser } from '../savings/test-support';
import { UsersController } from '../users/users.controller';
import { UsersService } from '../users/users.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtStrategy } from './strategies/jwt.strategy';

const PREFIX = 'uji-sandi-';
const LAMA = 'SandiLama#2026';
let prisma: PrismaService;
let auth: AuthService;
let users: UsersService;
let komunitas: KomunitasService;
let strategy: JwtStrategy;
const guard = new JwtAuthGuard(new Reflector());
const tag = () => randomUUID().slice(0, 8);

const mustChange = async (id: string) => (await prisma.user.findUniqueOrThrow({ where: { id } })).mustChangePassword;

async function admin() {
  const u = await makeUser(prisma);
  await prisma.globalRoleAssignment.create({ data: { userId: u.id, role: 'SUPER_ADMIN' } });
  return u;
}

/** Menjalankan JwtStrategy (baca DB) lalu JwtAuthGuard.handleRequest untuk handler tertentu. */
async function lewatGuard(userId: string, handler: (...a: never[]) => unknown, cls: new (...a: never[]) => unknown) {
  const user = await strategy.validate({
    sub: userId,
    tokenVersion: (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).tokenVersion,
    user: null as never
  });
  const ctx = { getHandler: () => handler, getClass: () => cls } as unknown as ExecutionContext;
  return guard.handleRequest(null, user, undefined, ctx);
}

const handlerOf = (cls: { prototype: object }, name: string) => (cls.prototype as Record<string, (...a: never[]) => unknown>)[name];

before(async () => {
  prisma = await createTestPrisma();
  auth = new AuthService(
    prisma,
    new JwtService({}),
    fakeConfig({ JWT_ACCESS_SECRET: 'a', JWT_REFRESH_SECRET: 'b', JWT_ACCESS_TTL: '15m', JWT_REFRESH_TTL: '7d' }) as never,
    { isConfigured: true, sendPasswordChangedEmail: async () => undefined } as never,
    null as never
  );
  users = new UsersService(prisma, auth);
  komunitas = new KomunitasService(prisma, auth, null as never, { syncCatalogWithFacilities: async () => undefined } as never);
  strategy = new JwtStrategy(fakeConfig({ JWT_ACCESS_SECRET: 'rahasia-uji' }) as never, prisma);
});

after(async () => {
  const extra = await prisma.user.findMany({ where: { email: { startsWith: PREFIX } }, select: { id: true } });
  const ids = extra.map((u) => u.id);
  await prisma.userSession.deleteMany({ where: { userId: { in: ids } } });
  await prisma.komunitasMembership.deleteMany({ where: { userId: { in: ids } } });
  await prisma.auditLog.deleteMany({ where: { OR: [{ actorId: { in: ids } }, { entityId: { in: ids } }] } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('A1: penanda mustChangePassword', () => {
  it('akun_lama_dan_fixture_false', async () => {
    const u = await makeUser(prisma);
    assert.equal(u.mustChangePassword, false);
    const me = await lewatGuard(u.id, handlerOf(UsersController, 'resetPassword'), UsersController);
    assert.equal((me as { mustChangePassword?: boolean }).mustChangePassword, false);
  });

  it('pengurus_membuat_akun_baru_tanpa_sandi_ditandai', async () => {
    const k = await makeKomunitas(prisma);
    const email = `${PREFIX}${tag()}@example.test`;
    const res = (await komunitas.addMember(k.id, { email, name: 'Warga Baru', role: 'ANGGOTA' } as never)) as { tempPassword?: string };
    assert.ok(res.tempPassword);
    const row = await prisma.user.findFirstOrThrow({ where: { email } });
    assert.equal(row.mustChangePassword, true);
  });

  it('pengurus_membuat_akun_baru_dengan_sandi_sendiri_ditandai', async () => {
    const k = await makeKomunitas(prisma);
    const email = `${PREFIX}${tag()}@example.test`;
    await komunitas.addMember(k.id, { email, name: 'Warga Dua', role: 'ANGGOTA', password: 'SandiPengurus1' } as never);
    assert.equal((await prisma.user.findFirstOrThrow({ where: { email } })).mustChangePassword, true);
  });

  it('admin_mengatur_sandi_pengguna_lain_menandai_dan_ke_diri_sendiri_tidak', async () => {
    const actor = await admin();
    const target = await makeUser(prisma);
    await users.resetPassword(target.id, actor.id, 'SandiAdmin#2026');
    assert.equal(await mustChange(target.id), true);
    await users.resetPassword(actor.id, actor.id, 'SandiSendiri#2026');
    assert.equal(await mustChange(actor.id), false, 'admin global tidak terkunci oleh sandinya sendiri');
  });

  it('login_dan_me_membawa_mustChangePassword', async () => {
    const u = await makeUser(prisma);
    await prisma.user.update({ where: { id: u.id }, data: { passwordHash: hashPassword(LAMA), mustChangePassword: true } });
    const tokens = await auth.login(u.email, LAMA);
    assert.ok('user' in tokens);
    assert.equal(tokens.user.mustChangePassword, true);
    const me = await auth.getMe(await lewatGuard(u.id, handlerOf(AuthController, 'me'), AuthController));
    assert.equal(me.mustChangePassword, true);
    const lain = await makeUser(prisma);
    await prisma.user.update({ where: { id: lain.id }, data: { passwordHash: hashPassword(LAMA) } });
    const t2 = await auth.login(lain.email, LAMA);
    assert.ok('user' in t2);
    assert.equal(t2.user.mustChangePassword, false);
  });
});

describe('A1: penegakan di JwtAuthGuard', () => {
  it('endpoint_lain_403_MUST_CHANGE_PASSWORD', async () => {
    const u = await makeUser(prisma);
    await prisma.user.update({ where: { id: u.id }, data: { mustChangePassword: true } });
    for (const name of ['myContact', 'updateMe', 'deleteMe']) {
      await assert.rejects(lewatGuard(u.id, handlerOf(AuthController, name), AuthController), (err: unknown) => {
        assert.ok(err instanceof ForbiddenException);
        const body = err.getResponse() as { message: string; data: { code: string } };
        assert.equal(body.data.code, 'MUST_CHANGE_PASSWORD');
        assert.equal(body.message, 'Ganti kata sandi sementara terlebih dahulu.');
        return true;
      });
    }
    await assert.rejects(lewatGuard(u.id, handlerOf(UsersController, 'resetPassword'), UsersController), ForbiddenException);
  });

  it('me_change_password_logout_tetap_jalan', async () => {
    const u = await makeUser(prisma);
    await prisma.user.update({ where: { id: u.id }, data: { mustChangePassword: true } });
    for (const name of ['me', 'changePassword', 'logout']) {
      const out = await lewatGuard(u.id, handlerOf(AuthController, name), AuthController);
      assert.equal((out as { id: string }).id, u.id, name);
    }
  });

  it('refresh_tetap_jalan_tanpa_jwt', async () => {
    const u = await makeUser(prisma);
    await prisma.user.update({ where: { id: u.id }, data: { passwordHash: hashPassword(LAMA), mustChangePassword: true } });
    const tokens = await auth.login(u.email, LAMA);
    assert.ok('refreshToken' in tokens);
    const baru = await auth.refresh(tokens.refreshToken);
    assert.equal(baru.user.mustChangePassword, true);
    const guards = (Reflect.getMetadata('__guards__', handlerOf(AuthController, 'refresh')) ?? []) as unknown[];
    assert.equal(guards.includes(JwtAuthGuard), false, 'refresh tidak lewat JwtAuthGuard');
  });

  it('setelah_ganti_sandi_akses_normal_dan_penanda_false', async () => {
    const u = await makeUser(prisma);
    await prisma.user.update({ where: { id: u.id }, data: { passwordHash: hashPassword(LAMA), mustChangePassword: true } });
    await assert.rejects(auth.changePassword(u.id, { currentPassword: LAMA, newPassword: LAMA }), BadRequestException);
    assert.equal(await mustChange(u.id), true, 'sandi sama ditolak, penanda tetap');
    await auth.changePassword(u.id, { currentPassword: LAMA, newPassword: 'SandiBaru#2026' });
    assert.equal(await mustChange(u.id), false);
    const out = await lewatGuard(u.id, handlerOf(AuthController, 'myContact'), AuthController);
    assert.equal((out as { id: string }).id, u.id);
  });

  it('reset_lewat_lupa_sandi_menghapus_penanda', async () => {
    const u = await makeUser(prisma);
    await prisma.user.update({ where: { id: u.id }, data: { mustChangePassword: true } });
    const resetToken = new JwtService({}).sign({ sub: u.id, scope: 'password_reset', tokenVersion: u.tokenVersion }, { secret: 'a' });
    await auth.resetPassword(resetToken, 'SandiReset#2026');
    assert.equal(await mustChange(u.id), false);
  });
});
