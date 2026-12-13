/**
 * Kode galat auth yang bisa dibaca mesin (`data.code`), bentuk sama dengan MUST_CHANGE_PASSWORD. Aditif: `message` dan status lama tidak berubah.
 * Berjalan di rumahpilah_test. Jalankan: pnpm test:auth-kode
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Module, UnauthorizedException } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { hashPassword } from '@green-community/database';
import { HttpExceptionFilter } from '../common/filters/http-exception.filter';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, fakeConfig, makeKomunitas, makeMembership, makeUser } from '../savings/test-support';
import { AUTH_THROTTLE, authThrottlerModule } from './auth-throttle';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { MfaService } from './mfa.service';

const SANDI = 'SandiUji#2026';
let prisma: PrismaService;
let service: AuthService;
let mfa: MfaService;
const config = fakeConfig({
  JWT_ACCESS_SECRET: 'rahasia-uji-akses',
  JWT_REFRESH_SECRET: 'rahasia-uji-refresh',
  JWT_ACCESS_TTL: '15m',
  JWT_REFRESH_TTL: '7d'
});

type Body = { message: string; data: { code: string; [k: string]: unknown } };
/** Menjalankan aksi yang harus gagal, lalu memeriksa kelas, status, pesan lama, dan data.code. */
async function galat(
  run: () => Promise<unknown>,
  status: number,
  message: string | RegExp,
  code: string,
  extra: Record<string, unknown> = {}
) {
  await assert.rejects(run, (err: unknown) => {
    const e = err as { getStatus(): number; getResponse(): Body; message: string };
    assert.equal(e.getStatus(), status);
    const body = e.getResponse();
    if (typeof message === 'string') assert.equal(body.message, message);
    else assert.match(body.message, message);
    assert.equal(body.data.code, code);
    for (const [k, v] of Object.entries(extra)) assert.deepEqual(body.data[k], v, k);
    return true;
  });
}

async function akun(patch: Record<string, unknown> = {}) {
  const u = await makeUser(prisma);
  return prisma.user.update({ where: { id: u.id }, data: { passwordHash: hashPassword(SANDI), ...patch } });
}

before(async () => {
  prisma = await createTestPrisma();
  mfa = new MfaService(prisma, new JwtService({}), config as never);
  service = new AuthService(prisma, new JwtService({}), config as never, { isConfigured: true } as never, mfa);
});
after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('login', () => {
  it('INVALID_CREDENTIALS_untuk_email_tak_dikenal_dan_sandi_salah', async () => {
    const u = await akun();
    const msg = 'Email atau kata sandi salah';
    await galat(() => service.login(`tidak-ada-${randomUUID()}@example.test`, SANDI), 401, msg, 'INVALID_CREDENTIALS');
    await galat(() => service.login(u.email, 'salah-salah'), 401, msg, 'INVALID_CREDENTIALS');
  });

  it('akun_terhapus_hanya_ACCOUNT_DELETED_bila_sandi_benar', async () => {
    const u = await akun({ status: 'DELETED', deletedAt: new Date() });
    const msg = 'Email atau kata sandi salah';
    await galat(() => service.login(u.email, 'salah-salah'), 401, msg, 'INVALID_CREDENTIALS');
    await galat(() => service.login(u.email, SANDI), 401, msg, 'ACCOUNT_DELETED');
  });

  it('suspend_dan_nonaktif_hanya_setelah_sandi_benar', async () => {
    const s = await akun({ status: 'SUSPENDED' });
    await galat(() => service.login(s.email, 'salah-salah'), 401, 'Email atau kata sandi salah', 'INVALID_CREDENTIALS');
    await galat(() => service.login(s.email, SANDI), 401, /disuspend admin/, 'ACCOUNT_SUSPENDED');
    const n = await akun({ status: 'INACTIVE' });
    await galat(() => service.login(n.email, SANDI), 401, /dinonaktifkan admin/, 'ACCOUNT_INACTIVE');
  });

  it('komunitas_pending_dan_ditolak', async () => {
    const u = await akun();
    const k = await makeKomunitas(prisma);
    await makeMembership(prisma, u.id, k.id, 'PENGURUS');
    await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'PENDING' } });
    await galat(() => service.login(u.email, SANDI), 401, /masih menunggu verifikasi admin/, 'KOMUNITAS_PENDING');
    await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: 'REJECTED', documents: { note: 'Foto buram' } } });
    await galat(() => service.login(u.email, SANDI), 401, /ditolak\. Alasan: Foto buram/, 'KOMUNITAS_REJECTED', {
      rejectionReason: 'Foto buram',
      komunitasId: k.id
    });
    // Tanpa alasan: rejectionReason null, komunitasId tetap ada. Sandi salah tidak membuka apa pun.
    await prisma.komunitas.update({ where: { id: k.id }, data: { documents: {} } });
    await galat(() => service.login(u.email, SANDI), 401, /^Pendaftaran komunitas Anda ditolak\. Hubungi admin/, 'KOMUNITAS_REJECTED', {
      rejectionReason: null,
      komunitasId: k.id
    });
    await assert.rejects(
      () => service.login(u.email, 'salah-salah'),
      (err: unknown) => {
        const body = (err as UnauthorizedException).getResponse() as Body;
        assert.equal(body.data.code, 'INVALID_CREDENTIALS');
        assert.equal(body.data.rejectionReason, undefined);
        assert.equal(body.data.komunitasId, undefined);
        return true;
      }
    );
  });

  it('MFA_LOCKED_dengan_sisa_detik', async () => {
    const u = await akun({ totpEnabledAt: new Date(), totpSecret: 'x', mfaLockedUntil: new Date(Date.now() + 600_000) });
    await assert.rejects(
      () => service.login(u.email, SANDI),
      (err: unknown) => {
        const body = (err as UnauthorizedException).getResponse() as Body;
        assert.equal(body.message, 'Terlalu banyak percobaan verifikasi gagal. Coba lagi beberapa saat lagi.');
        assert.equal(body.data.code, 'MFA_LOCKED');
        const s = body.data.retryAfterSeconds as number;
        assert.ok(s > 590 && s <= 600, String(s));
        return true;
      }
    );
  });
});

describe('daftar, verifikasi email, lupa sandi', () => {
  it('EMAIL_TAKEN_dan_PHONE_TAKEN', async () => {
    const u = await akun({ phone: `08${Date.now().toString().slice(-10)}` });
    const dto = { name: 'Uji Daftar', password: SANDI };
    await galat(() => service.register({ ...dto, email: u.email.toUpperCase() } as never), 400, 'Email sudah terdaftar', 'EMAIL_TAKEN');
    await galat(
      () => service.register({ ...dto, email: `baru-${randomUUID()}@example.test`, phone: u.phone } as never),
      400,
      'Nomor telepon sudah terdaftar',
      'PHONE_TAKEN'
    );
  });

  it('OTP_INVALID_sama_untuk_email_tak_dikenal_dan_akun_tanpa_kode_aktif', async () => {
    const msg = 'Kode verifikasi tidak valid atau sudah kedaluwarsa';
    const u = await akun();
    await galat(() => service.verifyEmail(`tidak-ada-${randomUUID()}@example.test`, '123456'), 401, msg, 'OTP_INVALID');
    await galat(() => service.verifyEmail(u.email, '123456'), 401, msg, 'OTP_INVALID');
  });

  it('EMAIL_ALREADY_VERIFIED', async () => {
    const u = await akun({ emailVerifiedAt: new Date() });
    await galat(() => service.verifyEmail(u.email, '123456'), 400, 'Email sudah terverifikasi, silakan masuk', 'EMAIL_ALREADY_VERIFIED');
  });

  it('verifyEmail_pendingKomunitas_memuat_submittedAt_dan_alasan_hanya_bila_ditolak', async () => {
    const OTP = '123456';
    const siapkan = async (status: 'PENDING' | 'REJECTED', documents: object) => {
      const u = await akun({ emailVerifiedAt: null });
      const k = await makeKomunitas(prisma);
      await makeMembership(prisma, u.id, k.id, 'PENGURUS');
      await prisma.komunitas.update({ where: { id: k.id }, data: { verificationStatus: status, documents } });
      await prisma.emailVerificationOtp.create({
        data: { userId: u.id, otpHash: hashPassword(OTP), expiresAt: new Date(Date.now() + 600_000) }
      });
      return { u, k };
    };

    const a = await siapkan('PENDING', { note: 'catatan lama' });
    const rA = await service.verifyEmail(a.u.email, OTP);
    assert.equal(rA.tokens, null);
    const kA = await prisma.komunitas.findUniqueOrThrow({ where: { id: a.k.id } });
    assert.deepEqual(rA.pendingKomunitas, {
      id: a.k.id,
      name: kA.name,
      status: 'PENDING',
      submittedAt: kA.createdAt,
      rejectionReason: null
    });

    const b = await siapkan('REJECTED', { note: 'Foto buram' });
    const kB = await prisma.komunitas.findUniqueOrThrow({ where: { id: b.k.id } });
    const rB = await service.verifyEmail(b.u.email, OTP);
    assert.equal(rB.pendingKomunitas?.status, 'REJECTED');
    assert.equal(rB.pendingKomunitas?.rejectionReason, 'Foto buram');
    assert.deepEqual(rB.pendingKomunitas?.submittedAt, kB.createdAt);

    // Pengajuan ulang terakhir menggantikan createdAt.
    const c = await siapkan('PENDING', {});
    const waktu = new Date(Date.now() + 5_000);
    await prisma.auditLog.create({
      data: {
        actorId: c.u.id,
        action: 'KOMUNITAS_RESUBMITTED',
        entityType: 'Komunitas',
        entityId: c.k.id,
        komunitasId: c.k.id,
        createdAt: waktu
      }
    });
    const rC = await service.verifyEmail(c.u.email, OTP);
    assert.deepEqual(rC.pendingKomunitas?.submittedAt, waktu);
  });

  it('verify_otp_OTP_INVALID', async () => {
    const u = await akun();
    await galat(() => service.verifyOtp(u.email, '123456'), 401, 'Kode OTP tidak valid atau sudah kedaluwarsa', 'OTP_INVALID');
    await galat(
      () => service.verifyOtp(`x-${randomUUID()}@example.test`, '123456'),
      401,
      'Kode OTP tidak valid atau sudah kedaluwarsa',
      'OTP_INVALID'
    );
  });

  it('reset_sandi_token_rusak_dan_kedaluwarsa', async () => {
    const msg = 'Tautan reset kata sandi tidak valid atau sudah kedaluwarsa';
    const jwt = new JwtService({});
    const secret = 'rahasia-uji-akses';
    await galat(() => service.resetPassword('bukan-jwt', SANDI), 401, msg, 'RESET_TOKEN_INVALID');
    const lama = jwt.sign({ sub: 'x', scope: 'password_reset', tokenVersion: 0 }, { secret, expiresIn: -10 });
    await galat(() => service.resetPassword(lama, SANDI), 401, msg, 'RESET_TOKEN_EXPIRED');
    const salahScope = jwt.sign({ sub: 'x', scope: 'lain', tokenVersion: 0 }, { secret, expiresIn: 60 });
    await galat(() => service.resetPassword(salahScope, SANDI), 401, msg, 'RESET_TOKEN_INVALID');
  });

  it('resend_dan_forgot_tetap_diam_tanpa_penanda_agar_tak_membuka_enumerasi', async () => {
    assert.equal(await service.resendVerification(`x-${randomUUID()}@example.test`), undefined);
    assert.equal(await service.requestPasswordReset(`x-${randomUUID()}@example.test`), undefined);
  });
});

describe('MFA', () => {
  it('kode_salah_menyebut_sisa_lalu_MFA_LOCKED_dan_tetap_terkunci', async () => {
    const u = await akun();
    await mfa.startEnrollment(u.id);
    await prisma.user.update({ where: { id: u.id }, data: { totpEnabledAt: new Date() } });
    await galat(() => mfa.verifyChallenge(u.id, '000000'), 401, /^Kode verifikasi salah\. Sisa 4 percobaan/, 'MFA_CODE_INVALID', {
      attemptsRemaining: 4
    });
    for (const sisa of [3, 2, 1]) {
      await galat(() => mfa.verifyChallenge(u.id, '000000'), 401, /^Kode verifikasi salah\. Sisa/, 'MFA_CODE_INVALID', {
        attemptsRemaining: sisa
      });
    }
    await galat(() => mfa.verifyChallenge(u.id, '000000'), 401, /dikunci 15 menit/, 'MFA_LOCKED', { retryAfterSeconds: 900 });
    await assert.rejects(
      () => mfa.verifyChallenge(u.id, '000000'),
      (err: unknown) => {
        const body = (err as UnauthorizedException).getResponse() as Body;
        assert.equal(body.message, 'Terlalu banyak percobaan gagal. Coba lagi beberapa saat lagi.');
        assert.equal(body.data.code, 'MFA_LOCKED');
        assert.ok((body.data.retryAfterSeconds as number) > 890);
        return true;
      }
    );
  });

  it('token_mfa_tidak_sah_MFA_SESSION_INVALID', async () => {
    assert.throws(
      () => mfa.verifyMfaToken('bukan-jwt', 'mfa_challenge' as never),
      (err: unknown) =>
        (err as UnauthorizedException).getResponse() instanceof Object &&
        ((err as UnauthorizedException).getResponse() as Body).data.code === 'MFA_SESSION_INVALID'
    );
  });
});

describe('429 RATE_LIMITED', () => {
  @Module({
    imports: [authThrottlerModule()],
    controllers: [AuthController],
    providers: [{ provide: AuthService, useValue: { login: async () => ({ ok: true }) } }]
  })
  class TestModule {}

  let app: Awaited<ReturnType<typeof NestFactory.create>>;
  let base: string;
  before(async () => {
    app = await NestFactory.create(TestModule, { logger: false });
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  });
  after(async () => {
    await app.close();
  });

  it('data_code_dan_retryAfterSeconds_dengan_pesan_lama', async () => {
    let res: Response | null = null;
    for (let i = 0; i <= AUTH_THROTTLE.login.limit; i += 1) {
      res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    }
    assert.equal(res?.status, 429);
    const body = (await res!.json()) as { success: boolean; message: string; data: { code: string; retryAfterSeconds: number } };
    assert.equal(body.success, false);
    assert.match(body.message, /^Terlalu banyak percobaan\. Coba lagi dalam \d+ detik\.$/);
    assert.equal(body.data.code, 'RATE_LIMITED');
    assert.ok(body.data.retryAfterSeconds >= 1 && body.data.retryAfterSeconds <= 60, String(body.data.retryAfterSeconds));
    assert.equal(body.message, `Terlalu banyak percobaan. Coba lagi dalam ${body.data.retryAfterSeconds} detik.`);
  });
});
