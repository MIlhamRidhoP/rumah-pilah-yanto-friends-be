/**
 * PERBAIKAN-7 (B05, UX10): foto profil hanya dari penyimpanan sendiri (folder avatars milik pengguna itu), dan pesan 2FA yang
 * membedakan kode pemulihan serta menyebut sisa percobaan. Berjalan di rumahpilah_test.
 * Jalankan: pnpm exec tsx --test src/auth/auth-avatar-mfa.spec.ts
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { BadRequestException, UnauthorizedException } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { cleanupFixtures, createTestPrisma, fakeConfig, makeUser } from '../savings/test-support';
import { AuthService } from './auth.service';
import { generateTotpToken } from './mfa.crypto';
import { MfaService } from './mfa.service';

let prisma: PrismaService;
let auth: AuthService;
let mfa: MfaService;
const BASE = 'http://api.uji.test/uploads';
const config = fakeConfig({
  APP_PUBLIC_URL: 'http://api.uji.test',
  JWT_ACCESS_SECRET: 'rahasia-uji',
  MFA_SECRET_ENCRYPTION_KEY: 'a'.repeat(64)
});

before(async () => {
  prisma = await createTestPrisma();
  auth = new AuthService(prisma, null as never, config as never, null as never, null as never);
  mfa = new MfaService(prisma, null as never, config as never);
});
after(async () => {
  await cleanupFixtures(prisma);
  await prisma.$disconnect();
});

describe('B05: avatarUrl hanya URL unggahan sendiri', () => {
  it('url_server_luar_ditolak_dan_tidak_tersimpan', async () => {
    const u = await makeUser(prisma);
    await assert.rejects(auth.updateProfile(u.id, { avatarUrl: 'https://pelacak.luar.test/piksel.png' }), BadRequestException);
    await assert.rejects(auth.updateProfile(u.id, { avatarUrl: 'javascript:alert(1)' }), BadRequestException);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).avatarUrl, null);
  });

  it('foto_avatar_pengguna_lain_ditolak', async () => {
    const u = await makeUser(prisma);
    const lain = await makeUser(prisma);
    await assert.rejects(auth.updateProfile(u.id, { avatarUrl: `${BASE}/avatars/${lain.id}/1-ab12-foto.png` }), BadRequestException);
  });

  it('unggahan_sendiri_diterima_dan_null_menghapus', async () => {
    const u = await makeUser(prisma);
    const url = `${BASE}/avatars/${u.id}/1732000000000-a1b2c3-foto.jpg`;
    const res = await auth.updateProfile(u.id, { avatarUrl: url });
    assert.equal(res.avatarUrl, url);
    const cleared = await auth.updateProfile(u.id, { avatarUrl: null });
    assert.equal(cleared.avatarUrl, null);
  });
});

async function userWithMfa() {
  const u = await makeUser(prisma);
  const { secret } = await mfa.startEnrollment(u.id);
  const { recoveryCodes } = await mfa.confirmEnrollment(u.id, generateTotpToken(secret));
  return { u, secret, recoveryCodes };
}

function wrongCode(secret: string) {
  const valid = new Set([-30_000, 0, 30_000].map((d) => generateTotpToken(secret, Date.now() + d)));
  return ['000000', '111111', '222222'].find((c) => !valid.has(c))!;
}

describe('UX10: 2FA dan kode pemulihan', () => {
  it('nonaktifkan_dengan_kode_pemulihan_diberi_pesan_khusus_dan_kode_tidak_terpakai', async () => {
    const { u, recoveryCodes } = await userWithMfa();
    await assert.rejects(mfa.disable(u.id, recoveryCodes[0]), (e: unknown) => {
      assert.ok(e instanceof BadRequestException);
      assert.match(e.message, /kode 6 digit dari aplikasi authenticator/);
      assert.match(e.message, /kode pemulihan/i);
      return true;
    });
    assert.ok((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).totpEnabledAt, '2FA tetap aktif');
    assert.equal((await mfa.getStatus(u.id)).recoveryCodesRemaining, recoveryCodes.length);
  });

  it('buat_ulang_kode_dengan_kode_pemulihan_diberi_pesan_khusus', async () => {
    const { u, recoveryCodes } = await userWithMfa();
    await assert.rejects(mfa.regenerateRecoveryCodes(u.id, recoveryCodes[1]), /kode 6 digit dari aplikasi authenticator/);
  });

  it('kode_6_digit_salah_tetap_kode_verifikasi_salah', async () => {
    const { u, secret } = await userWithMfa();
    await assert.rejects(
      mfa.disable(u.id, wrongCode(secret)),
      (e: unknown) => e instanceof UnauthorizedException && /salah/.test(e.message)
    );
  });

  it('kode_aplikasi_yang_benar_tetap_menonaktifkan', async () => {
    const { u, secret } = await userWithMfa();
    await mfa.disable(u.id, generateTotpToken(secret));
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).totpEnabledAt, null);
  });

  it('salah_saat_masuk_menyebut_sisa_percobaan', async () => {
    const { u, secret } = await userWithMfa();
    await assert.rejects(mfa.verifyChallenge(u.id, wrongCode(secret)), /Sisa 4 percobaan/);
    await assert.rejects(mfa.verifyChallenge(u.id, wrongCode(secret)), /Sisa 3 percobaan/);
  });

  it('percobaan_kelima_mengunci_dengan_pesan_lama_kunci', async () => {
    const { u, secret } = await userWithMfa();
    for (let i = 0; i < 4; i += 1) await assert.rejects(mfa.verifyChallenge(u.id, wrongCode(secret)));
    await assert.rejects(mfa.verifyChallenge(u.id, wrongCode(secret)), /dikunci 15 menit/);
    await assert.rejects(mfa.verifyChallenge(u.id, generateTotpToken(secret)), /Terlalu banyak percobaan/);
  });

  it('kode_pemulihan_dipakai_bersamaan_hanya_satu_yang_berhasil', async () => {
    const { u, recoveryCodes } = await userWithMfa();
    const hasil = await Promise.allSettled([1, 2, 3, 4].map(() => mfa.verifyChallenge(u.id, recoveryCodes[0])));
    assert.equal(hasil.filter((h) => h.status === 'fulfilled').length, 1);
    assert.equal((await mfa.getStatus(u.id)).recoveryCodesRemaining, recoveryCodes.length - 1);
  });
});
