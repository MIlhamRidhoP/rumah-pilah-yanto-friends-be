/**
 * Pengujian peningkatan OTP & Forgot Password:
 * - OTP_TTL_MINUTES terkonfigurasi (diteruskan ke expiresAt & MailService)
 * - OTP kedaluwarsa ditolak
 * - Konsumsi OTP atomik (dua verifikasi paralel hanya satu yang berhasil)
 * - Isolasi tujuan OTP (OTP verifikasi email tidak bisa dipakai untuk reset sandi dan sebaliknya)
 * - verifyEmail menolak akun non-ACTIVE & tidak membypass MFA (totpEnabledAt)
 * - resetPassword & changePassword mencabut seluruh baris UserSession aktif
 * - Validasi DTO (OTP wajib 6 digit angka, ResetPasswordDto mengikuti aturan SandiBaru: 8 sampai 128 karakter, tidak umum)
 * Berjalan di rumahpilah_test.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { hashPassword } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, fakeConfig, makeUser } from '../savings/test-support';
import { AuthService } from './auth.service';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';

let prisma: PrismaService;
const sent: { kind: 'reset' | 'verify'; to: string; otp: string; ttl?: number }[] = [];

const mail = {
  isConfigured: true,
  sendOtpEmail: async (to: string, otp: string, ttl?: number) => {
    sent.push({ kind: 'reset', to, otp, ttl });
  },
  sendVerificationEmail: async (to: string, otp: string, ttl?: number) => {
    sent.push({ kind: 'verify', to, otp, ttl });
  },
  sendPasswordChangedEmail: async () => undefined
};

function makeService(overrides: Record<string, unknown> = {}) {
  return new AuthService(
    prisma,
    new JwtService({}),
    fakeConfig({
      JWT_ACCESS_SECRET: 'rahasia-uji-akses',
      JWT_REFRESH_SECRET: 'rahasia-uji-refresh',
      JWT_ACCESS_TTL: '15m',
      JWT_REFRESH_TTL: '7d',
      ...overrides
    }) as never,
    mail as never,
    null as never
  );
}

const lastSent = (kind: 'reset' | 'verify', to: string) => {
  const hit = [...sent].reverse().find((s) => s.kind === kind && s.to === to);
  assert.ok(hit, `OTP ${kind} untuk ${to} terkirim`);
  return hit;
};

before(async () => {
  prisma = await createTestPrisma();
});
after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('OTP TTL terkonfigurasi & kedaluwarsa', () => {
  it('meneruskan_OTP_TTL_MINUTES_ke_db_dan_mail_service', async () => {
    const svc = makeService({ OTP_TTL_MINUTES: 4 });
    const user = await makeUser(prisma);
    const beforeMs = Date.now();
    await svc.issueEmailVerificationOtp(user.id, user.email);
    await svc.requestPasswordReset(user.email);

    const vMsg = lastSent('verify', user.email);
    const rMsg = lastSent('reset', user.email);
    assert.equal(vMsg.ttl, 4);
    assert.equal(rMsg.ttl, 4);

    const vRow = await prisma.emailVerificationOtp.findFirstOrThrow({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });
    const rRow = await prisma.passwordResetOtp.findFirstOrThrow({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });
    const deltaV = (vRow.expiresAt.getTime() - beforeMs) / 60_000;
    const deltaR = (rRow.expiresAt.getTime() - beforeMs) / 60_000;
    assert.ok(deltaV > 3.8 && deltaV <= 4.2, `deltaV=${deltaV}`);
    assert.ok(deltaR > 3.8 && deltaR <= 4.2, `deltaR=${deltaR}`);
  });

  it('menolak_otp_yang_sudah_kedaluwarsa', async () => {
    const svc = makeService();
    const user = await makeUser(prisma);
    await svc.issueEmailVerificationOtp(user.id, user.email);
    await svc.requestPasswordReset(user.email);
    const vOtp = lastSent('verify', user.email).otp;
    const rOtp = lastSent('reset', user.email).otp;

    const past = new Date(Date.now() - 10_000);
    await prisma.emailVerificationOtp.updateMany({ where: { userId: user.id }, data: { expiresAt: past } });
    await prisma.passwordResetOtp.updateMany({ where: { userId: user.id }, data: { expiresAt: past } });

    await assert.rejects(svc.verifyEmail(user.email, vOtp), UnauthorizedException);
    await assert.rejects(svc.verifyOtp(user.email, rOtp), UnauthorizedException);
  });
});

describe('Single-use atomik & isolasi tujuan OTP', () => {
  it('dua_verifyOtp_paralel_hanya_satu_yang_berhasil', async () => {
    const svc = makeService();
    const user = await makeUser(prisma);
    await svc.requestPasswordReset(user.email);
    const otp = lastSent('reset', user.email).otp;

    const res = await Promise.allSettled([svc.verifyOtp(user.email, otp), svc.verifyOtp(user.email, otp)]);
    assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(res.filter((r) => r.status === 'rejected').length, 1);
  });

  it('dua_verifyEmail_paralel_hanya_satu_yang_berhasil', async () => {
    const svc = makeService();
    const user = await makeUser(prisma);
    await svc.issueEmailVerificationOtp(user.id, user.email);
    const otp = lastSent('verify', user.email).otp;

    const res = await Promise.allSettled([svc.verifyEmail(user.email, otp), svc.verifyEmail(user.email, otp)]);
    assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(res.filter((r) => r.status === 'rejected').length, 1);
  });

  it('otp_verifikasi_tidak_bisa_dipakai_untuk_reset_dan_sebaliknya', async () => {
    const svc = makeService();
    const user = await makeUser(prisma);
    await svc.issueEmailVerificationOtp(user.id, user.email);
    const vOtp = lastSent('verify', user.email).otp;
    await assert.rejects(svc.verifyOtp(user.email, vOtp), UnauthorizedException);

    await svc.requestPasswordReset(user.email);
    const rOtp = lastSent('reset', user.email).otp;
    if (rOtp !== vOtp) {
      await assert.rejects(svc.verifyEmail(user.email, rOtp), UnauthorizedException);
    }
    const { resetToken } = await svc.verifyOtp(user.email, rOtp);
    assert.ok(resetToken);
  });
});

describe('Guard status akun & MFA pada verifyEmail', () => {
  it('menolak_akun_suspended_inactive_dan_deleted', async () => {
    const svc = makeService();
    for (const status of ['SUSPENDED', 'INACTIVE', 'DELETED'] as const) {
      const u = await makeUser(prisma);
      await prisma.user.update({ where: { id: u.id }, data: { status } });
      await prisma.emailVerificationOtp.create({
        data: { userId: u.id, otpHash: hashPassword('654321'), expiresAt: new Date(Date.now() + 600_000) }
      });
      await assert.rejects(svc.verifyEmail(u.email, '654321'), UnauthorizedException, `status=${status}`);
      const fresh = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
      assert.equal(fresh.emailVerifiedAt, null, `status=${status} tidak terverifikasi`);
    }
  });

  it('tidak_menerbitkan_token_bila_mfa_aktif', async () => {
    const svc = makeService();
    const u = await makeUser(prisma);
    await prisma.user.update({ where: { id: u.id }, data: { totpEnabledAt: new Date(), totpSecret: 'enc-dummy' } });
    await prisma.emailVerificationOtp.create({
      data: { userId: u.id, otpHash: hashPassword('246810'), expiresAt: new Date(Date.now() + 600_000) }
    });
    const result = await svc.verifyEmail(u.email, '246810');
    assert.equal(result.tokens, null);
    assert.equal(result.pendingKomunitas, null);
    const fresh = await prisma.user.findUniqueOrThrow({ where: { id: u.id } });
    assert.ok(fresh.emailVerifiedAt, 'email tetap ditandai terverifikasi');
  });
});

describe('Pencabutan UserSession saat resetPassword & changePassword', () => {
  it('resetPassword_mencabut_seluruh_sesi_perangkat_lama', async () => {
    const svc = makeService();
    const u = await makeUser(prisma);
    await prisma.user.update({ where: { id: u.id }, data: { passwordHash: hashPassword('SandiLama#1') } });

    const s1 = await svc.login(u.email, 'SandiLama#1', { userAgent: 'Chrome', ip: '203.0.113.10' });
    const s2 = await svc.login(u.email, 'SandiLama#1', { userAgent: 'Firefox', ip: '203.0.113.11' });
    assert.ok('refreshToken' in s1 && 'refreshToken' in s2);
    assert.equal((await svc.listDeviceSessions(u.id, null)).length, 2);

    await svc.requestPasswordReset(u.email);
    const { resetToken } = await svc.verifyOtp(u.email, lastSent('reset', u.email).otp);
    await svc.resetPassword(resetToken, 'SandiBaru#2');

    assert.equal((await svc.listDeviceSessions(u.id, null)).length, 0, 'semua UserSession lama dicabut');
    await assert.rejects(svc.refresh(s1.refreshToken), UnauthorizedException);
    await assert.rejects(svc.login(u.email, 'SandiLama#1'), UnauthorizedException);
    const s3 = await svc.login(u.email, 'SandiBaru#2', { userAgent: 'Edge', ip: '203.0.113.12' });
    assert.ok('accessToken' in s3);
    assert.equal((await svc.listDeviceSessions(u.id, null)).length, 1);
  });

  it('changePassword_mencabut_seluruh_sesi_perangkat_lama', async () => {
    const svc = makeService();
    const u = await makeUser(prisma);
    await prisma.user.update({ where: { id: u.id }, data: { passwordHash: hashPassword('SandiLama#1') } });
    await svc.login(u.email, 'SandiLama#1', { userAgent: 'Chrome', ip: '203.0.113.10' });
    assert.equal((await svc.listDeviceSessions(u.id, null)).length, 1);

    await svc.changePassword(u.id, { currentPassword: 'SandiLama#1', newPassword: 'SandiBaru#2' });
    assert.equal((await svc.listDeviceSessions(u.id, null)).length, 0);
  });
});

describe('Validasi DTO OTP & ResetPassword', () => {
  it('menolak_otp_non_digit_dan_sandi_baru_di_luar_aturan', async () => {
    const ve = await validate(plainToInstance(VerifyEmailDto, { email: 'a@b.id', otp: '12ab56' }));
    assert.ok(ve.length > 0);
    const vo = await validate(plainToInstance(VerifyOtpDto, { email: 'a@b.id', otp: '123 56' }));
    assert.ok(vo.length > 0);
    const rp = await validate(plainToInstance(ResetPasswordDto, { resetToken: 'tok', newPassword: `Kuat-2026-${'xyz7'.repeat(40)}` }));
    assert.ok(rp.length > 0);
    const rpOk = await validate(plainToInstance(ResetPasswordDto, { resetToken: 'tok', newPassword: 'Kuat-Sekali-2026!' }));
    assert.equal(rpOk.length, 0);
  });
});
