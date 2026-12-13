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
import { OTP_MAX_ATTEMPTS, OTP_MAX_FAILED_PER_HOUR } from './auth.constants';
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

  it('total_percobaan_salah_per_akun_per_jam_dibatasi_lintas_kode', async () => {
    const user = await makeUser(prisma);
    let otp = '';
    let failures = 0;
    while (failures < OTP_MAX_FAILED_PER_HOUR) {
      await service.requestPasswordReset(user.email);
      otp = lastOtp('reset', user.email);
      for (let i = 0; i < OTP_MAX_ATTEMPTS - 1 && failures < OTP_MAX_FAILED_PER_HOUR; i += 1) {
        await assert.rejects(service.verifyOtp(user.email, wrongOf(otp)), UnauthorizedException);
        failures += 1;
      }
    }
    // Tiap kode baru dipakai salah (jatah per kode - 1) kali, jadi batas per kode tidak pernah tercapai; kode terakhir yang masih
    // segar dan benar pun harus ditolak setelah batas per akun tercapai.
    await assert.rejects(service.verifyOtp(user.email, otp), UnauthorizedException);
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
    let otp = '';
    let failures = 0;
    while (failures < OTP_MAX_FAILED_PER_HOUR) {
      await service.resendVerification(user.email);
      otp = lastOtp('verify', user.email);
      for (let i = 0; i < OTP_MAX_ATTEMPTS - 1 && failures < OTP_MAX_FAILED_PER_HOUR; i += 1) {
        await assert.rejects(service.verifyEmail(user.email, wrongOf(otp)), UnauthorizedException);
        failures += 1;
      }
    }
    await assert.rejects(service.verifyEmail(user.email, otp), UnauthorizedException);
    const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    assert.equal(fresh.emailVerifiedAt, null, 'email tetap belum terverifikasi');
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
