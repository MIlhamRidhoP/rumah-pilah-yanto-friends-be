/**
 * PERBAIKAN-4 (A13, A06): endpoint logout yang mencabut sesi di BE, dan email tidak peka huruf besar-kecil di semua titik masuk
 * (daftar, login, lupa sandi, verifikasi, kirim ulang, tambah anggota, daftar komunitas, ubah email admin, cari email admin).
 * Berjalan di rumahpilah_test. Surel dipalsukan; OTP yang "dikirim" ditangkap.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BadRequestException, RequestMethod, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { hashPassword } from '@green-community/database';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { KomunitasService } from '../komunitas/komunitas.service';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeUser } from '../savings/test-support';
import { UsersService } from '../users/users.service';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';

let prisma: PrismaService;
let service: AuthService;
let users: UsersService;
let komunitas: KomunitasService;
const sent: { kind: 'reset' | 'verify'; to: string; otp: string }[] = [];
/** Awalan email/slug khusus spec ini; baris yang dibuat lewat service (bukan fixture) dihapus berdasarkan awalan ini di after(). */
const SPEC_PREFIXES = ['uji-lama-', 'uji-daftar-', 'uji-anggota-'];
const KOM_PREFIX = 'uji-kom-';

const mail = {
  isConfigured: true,
  sendOtpEmail: async (to: string, otp: string) => {
    sent.push({ kind: 'reset', to, otp });
  },
  sendVerificationEmail: async (to: string, otp: string) => {
    sent.push({ kind: 'verify', to, otp });
  },
  sendPasswordChangedEmail: async () => undefined
};
const lastOtp = (kind: 'reset' | 'verify', to: string) => {
  const hit = [...sent].reverse().find((s) => s.kind === kind && s.to.toLowerCase() === to.toLowerCase());
  assert.ok(hit, `OTP ${kind} untuk ${to} terkirim`);
  return hit.otp;
};
const tag = () => randomUUID().slice(0, 8);

/** Akun lama berhuruf besar (dibuat sebelum normalisasi), dengan sandi asli supaya bisa login. */
async function makeMixedCaseUser(password = 'sandiUji123') {
  const u = await makeUser(prisma);
  const email = `Uji-Lama-${tag()}@Example.TEST`;
  return prisma.user.update({ where: { id: u.id }, data: { email, passwordHash: hashPassword(password) } });
}

before(async () => {
  prisma = await createTestPrisma();
  service = new AuthService(
    prisma,
    new JwtService({}),
    fakeConfig({
      JWT_ACCESS_SECRET: 'rahasia-uji-akses',
      JWT_REFRESH_SECRET: 'rahasia-uji-refresh',
      JWT_ACCESS_TTL: '15m',
      JWT_REFRESH_TTL: '7d'
    }) as never,
    mail as never,
    null as never
  );
  users = new UsersService(prisma, service);
  const catalog = { syncCatalogWithFacilities: async () => undefined };
  komunitas = new KomunitasService(prisma, service, null as never, catalog as never);
});
after(async () => {
  // Berbasis pola awalan khusus spec ini (bukan semua @example.test), supaya tes yang gagal pun tidak meninggalkan baris dan spec lain
  // yang berjalan bersamaan tidak terganggu.
  const extra = await prisma.user.findMany({
    where: { OR: SPEC_PREFIXES.map((p) => ({ email: { contains: p, mode: 'insensitive' as const } })) },
    select: { id: true }
  });
  const ids = extra.map((u) => u.id);
  const koms = await prisma.komunitas.findMany({ where: { slug: { startsWith: KOM_PREFIX } }, select: { id: true } });
  const komIds = koms.map((k) => k.id);
  await prisma.komunitasMembership.deleteMany({ where: { OR: [{ userId: { in: ids } }, { komunitasId: { in: komIds } }] } });
  await prisma.komunitas.deleteMany({ where: { id: { in: komIds } } });
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('A13: logout mencabut sesi di BE', () => {
  it('rute_POST_auth_logout_ada_dan_dijaga_JwtAuthGuard', () => {
    const handler = (AuthController.prototype as unknown as Record<string, object>).logout;
    assert.equal(typeof handler, 'function', 'AuthController.logout ada');
    assert.equal(Reflect.getMetadata('path', handler), 'logout');
    assert.equal(Reflect.getMetadata('method', handler), RequestMethod.POST);
    const guards = (Reflect.getMetadata('__guards__', handler) ?? []) as unknown[];
    assert.ok(guards.includes(JwtAuthGuard), 'dijaga JwtAuthGuard');
  });

  it('setelah_logout_refresh_token_lama_ditolak', async () => {
    const user = await makeMixedCaseUser();
    const tokens = await service.login(user.email, 'sandiUji123');
    assert.ok('refreshToken' in tokens);
    // Pembanding: sebelum logout, refresh berhasil.
    await service.refresh(tokens.refreshToken);

    await service.logout(user.id);

    await assert.rejects(service.refresh(tokens.refreshToken), UnauthorizedException);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(row.tokenVersion, user.tokenVersion + 1, 'tokenVersion naik, jadi token akses lama juga mati di JwtStrategy');
  });
});

describe('A06: email tidak peka huruf besar-kecil', () => {
  it('dto_email_dipangkas_dan_dikecilkan_sebelum_divalidasi', async () => {
    const login = plainToInstance(LoginDto, { email: '  Agus.S@GMAIL.com ', password: 'abcdef' });
    assert.deepEqual(await validate(login), []);
    assert.equal(login.email, 'agus.s@gmail.com');
    const forgot = plainToInstance(ForgotPasswordDto, { email: ' A@B.CO ' });
    assert.equal(forgot.email, 'a@b.co');
    const reg = plainToInstance(RegisterDto, { name: 'x', email: 'X@Y.ID', password: 'abcdef' });
    assert.equal(reg.email, 'x@y.id');
  });

  it('dto_email_tidak_valid_berpesan_indonesia', async () => {
    const errors = await validate(plainToInstance(LoginDto, { email: '081234567890', password: 'abcdef' }));
    const messages = errors.flatMap((e) => Object.values(e.constraints ?? {}));
    assert.ok(messages.includes('Format email tidak valid'), `pesan: ${messages.join(' | ')}`);
  });

  it('daftar_menyimpan_email_huruf_kecil', async () => {
    const email = `Uji-Daftar-${tag()}@Example.TEST`;
    await service.register({ name: 'Uji Daftar', email: `  ${email} `, password: 'sandiUji123' });
    const row = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
    assert.ok(row);
    assert.equal(row.email, email.toLowerCase());
  });

  it('daftar_dengan_email_sama_beda_huruf_ditolak', async () => {
    const old = await makeMixedCaseUser();
    await assert.rejects(
      service.register({ name: 'Ganda', email: old.email.toLowerCase(), password: 'sandiUji123' }),
      (err: unknown) => err instanceof BadRequestException && err.message === 'Email sudah terdaftar'
    );
    const count = await prisma.user.count({ where: { email: { equals: old.email, mode: 'insensitive' } } });
    assert.equal(count, 1, 'tidak ada akun kedua');
  });

  it('login_huruf_besar_dan_akun_lama_berhuruf_besar_berhasil', async () => {
    const old = await makeMixedCaseUser();
    for (const variant of [old.email, old.email.toLowerCase(), old.email.toUpperCase(), `  ${old.email.toLowerCase()} `]) {
      const result = await service.login(variant, 'sandiUji123');
      assert.ok('accessToken' in result, `login dengan "${variant}" berhasil`);
      assert.equal(result.user.id, old.id);
    }
    await assert.rejects(service.login(old.email.toUpperCase(), 'salah-sandi'), UnauthorizedException);
  });

  it('lupa_sandi_dan_verifikasi_otp_huruf_besar', async () => {
    const old = await makeMixedCaseUser();
    await service.requestPasswordReset(old.email.toUpperCase());
    const otp = lastOtp('reset', old.email);
    const { resetToken } = await service.verifyOtp(old.email.toLowerCase(), otp);
    assert.ok(resetToken);
  });

  it('kirim_ulang_dan_verifikasi_email_huruf_besar', async () => {
    const old = await makeMixedCaseUser();
    await service.resendVerification(old.email.toUpperCase());
    const otp = lastOtp('verify', old.email);
    const result = await service.verifyEmail(old.email.toLowerCase(), otp);
    assert.ok(result.tokens, 'sesi diterbitkan');
    const row = await prisma.user.findUniqueOrThrow({ where: { id: old.id } });
    assert.ok(row.emailVerifiedAt, 'email terverifikasi');
  });

  it('tambah_anggota_memakai_akun_lama_bukan_membuat_duplikat', async () => {
    const old = await makeMixedCaseUser();
    const k = await makeKomunitas(prisma);
    const added = await komunitas.addMember(k.id, { email: old.email.toLowerCase(), name: 'Lama', role: 'ANGGOTA' });
    const count = await prisma.user.count({ where: { email: { equals: old.email, mode: 'insensitive' } } });
    assert.equal(count, 1, 'tidak ada akun kedua');
    // Keputusan tim No. 16: akun lama menerima undangan lebih dulu; saat diterima, akun lama yang menjadi anggota.
    assert.equal(added.invited, true, 'akun lama diundang bukan langsung dijadikan anggota');
    const invId = (added as { invitation: { id: string } }).invitation.id;
    await komunitas.respondInvitation(
      invId,
      { action: 'ACCEPT' },
      {
        id: old.id,
        email: old.email,
        name: old.name,
        avatarUrl: null,
        globalRole: null,
        memberships: []
      }
    );
    const membership = await prisma.komunitasMembership.findFirst({ where: { komunitasId: k.id, userId: old.id } });
    assert.ok(membership, 'akun lama yang dijadikan anggota setelah menerima undangan');
    await prisma.komunitasInvitation.deleteMany({ where: { komunitasId: k.id } });
    await prisma.komunitasMembership.deleteMany({ where: { komunitasId: k.id } });
  });

  it('tambah_anggota_baru_menyimpan_email_huruf_kecil', async () => {
    const k = await makeKomunitas(prisma);
    const email = `Uji-Anggota-${tag()}@Example.TEST`;
    await komunitas.addMember(k.id, { email, name: 'Baru', role: 'ANGGOTA' });
    const row = await prisma.user.findFirst({ where: { email: { equals: email, mode: 'insensitive' } } });
    assert.equal(row?.email, email.toLowerCase());
    await prisma.komunitasMembership.deleteMany({ where: { komunitasId: k.id } });
  });

  it('daftar_komunitas_dengan_email_sama_beda_huruf_ditolak', async () => {
    const old = await makeMixedCaseUser();
    const slug = `${KOM_PREFIX}${tag()}`;
    await assert.rejects(
      komunitas.register({
        komunitasName: slug,
        kecamatan: 'Uji',
        kelurahan: 'Uji',
        address: 'Alamat uji',
        contactName: 'Uji',
        contactPhone: `08${Date.now()}`.slice(0, 13),
        email: old.email.toUpperCase(),
        password: 'sandiUji123',
        facilities: []
      } as never),
      (err: unknown) => err instanceof BadRequestException && err.message === 'Email sudah terdaftar'
    );
  });

  it('admin_ubah_email_ke_milik_akun_lain_beda_huruf_ditolak', async () => {
    const actor = await makeUser(prisma);
    await prisma.globalRoleAssignment.create({ data: { userId: actor.id, role: 'SUPER_ADMIN' } });
    const old = await makeMixedCaseUser();
    const target = await makeUser(prisma);
    await assert.rejects(
      users.updateUser(target.id, actor.id, { email: old.email.toLowerCase() }),
      (err: unknown) => err instanceof BadRequestException && err.message === 'Email sudah digunakan akun lain'
    );
    await assert.rejects(
      users.createAdmin({ name: 'Admin Ganda', email: old.email.toLowerCase(), password: 'sandiUji123' }, actor.id),
      (err: unknown) => err instanceof BadRequestException && err.message === 'Email sudah terdaftar'
    );
    await prisma.globalRoleAssignment.deleteMany({ where: { userId: actor.id } });
  });

  it('admin_cari_email_tidak_peka_huruf', async () => {
    const old = await makeMixedCaseUser();
    const found = await users.findByEmail(old.email.toLowerCase());
    assert.equal(found?.id, old.id);
  });
});
