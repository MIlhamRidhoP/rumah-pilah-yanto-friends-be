/**
 * PERBAIKAN-1 (A01, A05): token reset sandi sekali pakai, OTP lama batal saat OTP baru dibuat, dan batas total percobaan salah per akun
 * per jam. Berjalan di rumahpilah_test. Surel dipalsukan dan kode yang "dikirim" ditangkap, supaya tiap OTP berbeda (acak).
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { verifyPassword } from '@green-community/database';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, fakeConfig, makeUser } from '../savings/test-support';
import { OTP_MAX_ATTEMPTS, OTP_MAX_FAILED_PER_HOUR, OTP_REQUEST_MAX_PER_HOUR } from './auth.constants';
import { AuthService } from './auth.service';

let prisma: PrismaService;
let service: AuthService;
const sent: { kind: 'reset' | 'verify'; to: string; otp: string }[] = [];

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
  const hit = [...sent].reverse().find((s) => s.kind === kind && s.to === to);
  assert.ok(hit, `OTP ${kind} untuk ${to} terkirim`);
  return hit.otp;
};
/** Kode 6 digit yang pasti berbeda dari kode asli. */
const wrongOf = (otp: string) => String((Number(otp) + 1) % 1_000_000).padStart(6, '0');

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
});
after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('A01: token reset sandi sekali pakai', () => {
  it('token_yang_sama_ditolak_pada_pemakaian_kedua', async () => {
    const user = await makeUser(prisma);
    await service.requestPasswordReset(user.email);
    const { resetToken } = await service.verifyOtp(user.email, lastOtp('reset', user.email));

    await service.resetPassword(resetToken, 'sandiPertama1');
    await assert.rejects(service.resetPassword(resetToken, 'sandiKedua2'), UnauthorizedException);

    const after1 = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.ok(verifyPassword('sandiPertama1', after1.passwordHash), 'sandi tetap dari pemakaian pertama');
  });

  it('dua_pemakaian_bersamaan_hanya_satu_yang_berhasil', async () => {
    const user = await makeUser(prisma);
    await service.requestPasswordReset(user.email);
    const { resetToken } = await service.verifyOtp(user.email, lastOtp('reset', user.email));

    const results = await Promise.allSettled([
      service.resetPassword(resetToken, 'sandiA12345'),
      service.resetPassword(resetToken, 'sandiB12345')
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'tepat satu berhasil');
    const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(fresh.tokenVersion, user.tokenVersion + 1, 'tokenVersion naik tepat sekali');
  });

  it('token_lama_mati_bila_sesi_dicabut_sebelum_dipakai', async () => {
    const user = await makeUser(prisma);
    await service.requestPasswordReset(user.email);
    const { resetToken } = await service.verifyOtp(user.email, lastOtp('reset', user.email));
    await service.invalidateSessions(user.id);
    await assert.rejects(service.resetPassword(resetToken, 'sandiBaru123'), UnauthorizedException);
  });
});

describe('A05: OTP lupa sandi', () => {
  it('kode_lama_batal_saat_kode_baru_diminta', async () => {
    const user = await makeUser(prisma);
    await service.requestPasswordReset(user.email);
    const first = lastOtp('reset', user.email);
    await service.requestPasswordReset(user.email);
    const second = lastOtp('reset', user.email);
    // Kemungkinan dua kode acak sama sangat kecil; bila sama, tes ini tidak bermakna.
    assert.notEqual(first, second, 'prasyarat: dua kode berbeda');

    await assert.rejects(service.verifyOtp(user.email, first), UnauthorizedException, 'kode lama ditolak');
    const { resetToken } = await service.verifyOtp(user.email, second);
    assert.ok(resetToken);
  });

  it('kode_lama_tidak_hidup_lagi_setelah_kode_baru_habis_jatah', async () => {
    const user = await makeUser(prisma);
    await service.requestPasswordReset(user.email);
    const first = lastOtp('reset', user.email);
    await service.requestPasswordReset(user.email);
    const second = lastOtp('reset', user.email);
    // Habiskan jatah kode kedua (sampai baris itu ditandai terpakai).
    for (let i = 0; i <= OTP_MAX_ATTEMPTS; i += 1) {
      await assert.rejects(service.verifyOtp(user.email, wrongOf(second)), UnauthorizedException);
    }
    await assert.rejects(service.verifyOtp(user.email, first), UnauthorizedException, 'kode pertama tetap batal');
  });

  // K6 (audit 17 Des): OTP lama yang dihabiskan percobaannya (siapa pun yang menebak) tidak mengunci reset sandi pemilik akun; OTP baru
  // mulai dari hitungan percobaan 0. Batas per jam (OTP_MAX_FAILED_PER_HOUR) dan batas penerbitan (3 per jam) tetap berlaku.
  it('otp_baru_mereset_hitungan_percobaan_per_otp_setelah_otp_lama_habis', async () => {
    const user = await makeUser(prisma);
    await service.requestPasswordReset(user.email);
    const lama = lastOtp('reset', user.email);
    for (let i = 0; i < OTP_MAX_ATTEMPTS; i += 1) {
      await assert.rejects(service.verifyOtp(user.email, wrongOf(lama)), UnauthorizedException);
    }
    await assert.rejects(service.verifyOtp(user.email, lama), UnauthorizedException, 'OTP lama terkunci walau kodenya benar');
    await service.requestPasswordReset(user.email);
    const baru = lastOtp('reset', user.email);
    assert.notEqual(baru, lama, 'prasyarat: dua kode berbeda');
    const row = await prisma.passwordResetOtp.findFirstOrThrow({ where: { userId: user.id, consumedAt: null } });
    assert.equal(row.attempts, 0, 'OTP baru mulai dari 0 percobaan');
    assert.ok((await service.verifyOtp(user.email, baru)).resetToken, 'OTP baru yang benar diterima');
  });

  it('penerbitan_otp_tetap_dibatasi_per_jam', async () => {
    const user = await makeUser(prisma);
    for (let i = 0; i < OTP_REQUEST_MAX_PER_HOUR + 2; i += 1) await service.requestPasswordReset(user.email);
    assert.equal(await prisma.passwordResetOtp.count({ where: { userId: user.id } }), OTP_REQUEST_MAX_PER_HOUR);
  });

  it('total_percobaan_salah_per_akun_per_jam_dibatasi_lintas_kode', async () => {
    const user = await makeUser(prisma);
    await service.requestPasswordReset(user.email);
    const otp = lastOtp('reset', user.email);
    // Riwayat kode lama (hangus) dengan total salah pas 29: kode baru yang benar masih diterima (batas akun-total = 30, B-5).
    await prisma.passwordResetOtp.createMany({
      data: [5, 5, 5, 5, 5, 4].map((attempts) => ({
        userId: user.id,
        otpHash: 'x',
        expiresAt: new Date(Date.now() + 60_000),
        attempts,
        consumedAt: new Date()
      }))
    });
    assert.equal(OTP_MAX_FAILED_PER_HOUR, 30);
    const ok = await service.verifyOtp(user.email, otp);
    assert.ok(ok.resetToken);
    // Total 30: kode yang benar pun ditolak.
    const user2 = await makeUser(prisma);
    await service.requestPasswordReset(user2.email);
    const otp2 = lastOtp('reset', user2.email);
    await prisma.passwordResetOtp.createMany({
      data: [5, 5, 5, 5, 5, 5].map((attempts) => ({
        userId: user2.id,
        otpHash: 'x',
        expiresAt: new Date(Date.now() + 60_000),
        attempts,
        consumedAt: new Date()
      }))
    });
    await assert.rejects(service.verifyOtp(user2.email, otp2), UnauthorizedException);
  });

  it('b5_batas_per_ip_tidak_menghanguskan_otp_korban_dan_ip_lain_tetap_bisa', async () => {
    const korban = await makeUser(prisma);
    await service.requestPasswordReset(korban.email);
    const otp = lastOtp('reset', korban.email);
    // Penyerang dari satu IP: hanya OTP_MAX_ATTEMPTS-1 salah yang menyentuh hitungan kode, sisanya ditolak tanpa menyentuhnya.
    for (let i = 0; i < OTP_MAX_ATTEMPTS + 5; i += 1) {
      await assert.rejects(service.verifyOtp(korban.email, wrongOf(otp), '203.0.113.9'), UnauthorizedException);
    }
    const row = await prisma.passwordResetOtp.findFirstOrThrow({ where: { userId: korban.id } });
    assert.equal(row.attempts, OTP_MAX_ATTEMPTS - 1, 'kode korban belum hangus (tersisa 1 jatah)');
    assert.equal(row.consumedAt, null);
    // IP penyerang terkunci juga untuk kode yang benar; IP korban sendiri tetap bisa.
    await assert.rejects(service.verifyOtp(korban.email, otp, '203.0.113.9'), UnauthorizedException);
    const { resetToken } = await service.verifyOtp(korban.email, otp, '198.51.100.7');
    assert.ok(resetToken);
  });
});

describe('A05: OTP verifikasi email', () => {
  it('kode_lama_batal_saat_kode_baru_diminta', async () => {
    const user = await makeUser(prisma);
    await service.issueEmailVerificationOtp(user.id, user.email);
    const first = lastOtp('verify', user.email);
    await service.resendVerification(user.email);
    const second = lastOtp('verify', user.email);
    assert.notEqual(first, second, 'prasyarat: dua kode berbeda');

    await assert.rejects(service.verifyEmail(user.email, first), UnauthorizedException, 'kode lama ditolak');
    const result = await service.verifyEmail(user.email, second);
    assert.ok(result.tokens, 'kode terbaru diterima');
  });

  it('kode_lama_tidak_hidup_lagi_setelah_kode_baru_habis_jatah', async () => {
    const user = await makeUser(prisma);
    await service.issueEmailVerificationOtp(user.id, user.email);
    const first = lastOtp('verify', user.email);
    await service.resendVerification(user.email);
    const second = lastOtp('verify', user.email);
    for (let i = 0; i <= OTP_MAX_ATTEMPTS; i += 1) {
      await assert.rejects(service.verifyEmail(user.email, wrongOf(second)), UnauthorizedException);
    }
    await assert.rejects(service.verifyEmail(user.email, first), UnauthorizedException, 'kode pertama tetap batal');
  });

  it('total_percobaan_salah_per_akun_per_jam_dibatasi_lintas_kode', async () => {
    const user = await makeUser(prisma);
    await service.resendVerification(user.email);
    const otp = lastOtp('verify', user.email);
    await prisma.emailVerificationOtp.createMany({
      data: [5, 5, 5, 5, 5, 5].map((attempts) => ({
        userId: user.id,
        otpHash: 'x',
        expiresAt: new Date(Date.now() + 60_000),
        attempts,
        consumedAt: new Date()
      }))
    });
    await assert.rejects(service.verifyEmail(user.email, otp), UnauthorizedException);
    const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(fresh.emailVerifiedAt, null, 'email tetap belum terverifikasi');
  });

  it('b5_batas_per_ip_verifikasi_email', async () => {
    const korban = await makeUser(prisma);
    await service.issueEmailVerificationOtp(korban.id, korban.email);
    const otp = lastOtp('verify', korban.email);
    for (let i = 0; i < OTP_MAX_ATTEMPTS + 3; i += 1) {
      await assert.rejects(service.verifyEmail(korban.email, wrongOf(otp), '203.0.113.20'), UnauthorizedException);
    }
    const row = await prisma.emailVerificationOtp.findFirstOrThrow({ where: { userId: korban.id } });
    assert.equal(row.attempts, OTP_MAX_ATTEMPTS - 1);
    const ok = await service.verifyEmail(korban.email, otp, '198.51.100.8');
    assert.ok(ok.tokens);
  });
});

describe('Repo publik: OTP statis hanya di luar production', () => {
  const buat = (nodeEnv: string, allowStatic?: string) => {
    const kirim: string[] = [];
    const mailMati = {
      isConfigured: false,
      sendOtpEmail: async (_to: string, otp: string) => void kirim.push(otp),
      sendVerificationEmail: async (_to: string, otp: string) => void kirim.push(otp),
      sendPasswordChangedEmail: async () => undefined
    };
    const svc = new AuthService(
      prisma,
      new JwtService({}),
      fakeConfig({
        NODE_ENV: nodeEnv,
        ALLOW_STATIC_OTP: allowStatic,
        JWT_ACCESS_SECRET: 'rahasia-uji-akses',
        JWT_REFRESH_SECRET: 'rahasia-uji-refresh',
        JWT_ACCESS_TTL: '15m',
        JWT_REFRESH_TTL: '7d'
      }) as never,
      mailMati as never,
      null as never
    );
    return { svc, kirim };
  };

  it('production_tanpa_email_tidak_memakai_kode_statis', async () => {
    const { svc, kirim } = buat('production');
    const user = await makeUser(prisma);
    await svc.requestPasswordReset(user.email);
    assert.equal(kirim.length, 1);
    assert.notEqual(kirim[0], '123456');
    await assert.rejects(svc.verifyOtp(user.email, '123456'));
  });

  it('production_dengan_allow_static_otp_tetap_acak', async () => {
    const { svc, kirim } = buat('production', 'true');
    const user = await makeUser(prisma);
    await svc.requestPasswordReset(user.email);
    assert.notEqual(kirim[0], '123456');
  });

  it('development_tanpa_flag_tetap_acak_(NODE_ENV_lupa_disetel)', async () => {
    const { svc, kirim } = buat('development');
    const user = await makeUser(prisma);
    await svc.requestPasswordReset(user.email);
    assert.equal(kirim.length, 1);
    assert.notEqual(kirim[0], '123456');
    await assert.rejects(svc.verifyOtp(user.email, '123456'));
  });

  it('development_dengan_allow_static_otp_true_memakai_kode_statis', async () => {
    const { svc, kirim } = buat('development', 'true');
    const user = await makeUser(prisma);
    await svc.requestPasswordReset(user.email);
    assert.equal(kirim[0], '123456');
  });

  it('allow_static_otp_selain_true_diabaikan', async () => {
    const { svc, kirim } = buat('development', '1');
    const user = await makeUser(prisma);
    await svc.requestPasswordReset(user.email);
    assert.notEqual(kirim[0], '123456');
  });
});

describe('Token reset sandi tidak boleh jadi access token (JwtStrategy)', () => {
  it('resetToken_ditolak_access_token_normal_lolos', async () => {
    const { JwtStrategy } = await import('./strategies/jwt.strategy');
    const strategy = new JwtStrategy(fakeConfig({ JWT_ACCESS_SECRET: 'rahasia-uji-akses' }) as never, prisma);
    const user = await makeUser(prisma);
    await service.requestPasswordReset(user.email);
    const { resetToken } = await service.verifyOtp(user.email, lastOtp('reset', user.email));
    const jwt = new JwtService({});
    const payload = jwt.verify(resetToken, { secret: 'rahasia-uji-akses' });
    assert.equal(payload.scope, 'password_reset');
    await assert.rejects(strategy.validate(payload), UnauthorizedException);

    const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    const aksesAsli = { sub: user.id, tokenVersion: fresh.tokenVersion };
    const hasil = await strategy.validate(aksesAsli as never);
    assert.equal(hasil.id, user.id);
  });
});
