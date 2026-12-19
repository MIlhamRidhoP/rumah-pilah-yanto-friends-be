/**
 * PERBAIKAN-1 (A02): pembatas laju jalur auth tanpa login. Metadata dekorator diperiksa untuk semua rute; perilaku 429 dibuktikan lewat
 * aplikasi Nest sungguhan (service dipalsukan, tanpa database) dengan permintaan HTTP ke port acak di localhost.
 */
import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ThrottlerGuard } from '@nestjs/throttler';
import { AUTH_THROTTLE, authThrottlerModule } from './auth-throttle';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { MfaController } from './mfa.controller';

const guardsOf = (handler: unknown) => (Reflect.getMetadata('__guards__', handler as object) ?? []) as unknown[];
const limitOf = (handler: unknown) => Reflect.getMetadata('THROTTLER:LIMITdefault', handler as object) as number | undefined;
const ttlOf = (handler: unknown) => Reflect.getMetadata('THROTTLER:TTLdefault', handler as object) as number | undefined;

const stubAuth = {
  login: async () => ({ ok: true }),
  verifyOtp: async () => ({ ok: true }),
  register: async () => undefined
};

@Module({
  imports: [authThrottlerModule()],
  controllers: [AuthController],
  providers: [{ provide: AuthService, useValue: stubAuth }]
})
class TestModule {}

describe('pembatas laju jalur auth', () => {
  let app: Awaited<ReturnType<typeof NestFactory.create>>;
  let base: string;

  before(async () => {
    app = await NestFactory.create(TestModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    base = `http://127.0.0.1:${address.port}`;
  });
  after(async () => {
    await app.close();
  });

  it('batas_dan_ttl_tercatat', () => {
    assert.deepEqual(AUTH_THROTTLE, {
      login: { limit: 10, ttl: 60_000 },
      register: { limit: 5, ttl: 60_000 },
      verifyEmail: { limit: 10, ttl: 60_000 },
      resendVerification: { limit: 5, ttl: 60_000 },
      forgotPassword: { limit: 5, ttl: 60_000 },
      verifyOtp: { limit: 10, ttl: 60_000 },
      resetPassword: { limit: 5, ttl: 60_000 },
      mfaVerify: { limit: 10, ttl: 60_000 }
    });
  });

  it('semua_rute_auth_tanpa_login_dipasangi_throttle_dengan_batasnya_sendiri', () => {
    const auth = AuthController.prototype as unknown as Record<string, unknown>;
    const mfa = MfaController.prototype as unknown as Record<string, unknown>;
    const routes: [string, unknown, { limit: number; ttl: number }][] = [
      ['login', auth.login, AUTH_THROTTLE.login],
      ['register', auth.register, AUTH_THROTTLE.register],
      ['verifyEmail', auth.verifyEmail, AUTH_THROTTLE.verifyEmail],
      ['resendVerification', auth.resendVerification, AUTH_THROTTLE.resendVerification],
      ['forgotPassword', auth.forgotPassword, AUTH_THROTTLE.forgotPassword],
      ['verifyOtp', auth.verifyOtp, AUTH_THROTTLE.verifyOtp],
      ['resetPassword', auth.resetPassword, AUTH_THROTTLE.resetPassword],
      ['mfa.verify', mfa.verify, AUTH_THROTTLE.mfaVerify]
    ];
    for (const [name, handler, expected] of routes) {
      assert.ok(guardsOf(handler).includes(ThrottlerGuard), `${name}: ThrottlerGuard`);
      assert.equal(limitOf(handler), expected.limit, `${name}: batas`);
      assert.equal(ttlOf(handler), expected.ttl, `${name}: ttl`);
    }
  });

  it('throttle_mfa_verify_berjalan_sebelum_guard_token_mfa', () => {
    // Urutan guard: ThrottlerGuard dulu, supaya tebakan dengan token MFA tidak sah pun ikut terhitung.
    const guards = guardsOf((MfaController.prototype as unknown as Record<string, unknown>).verify);
    assert.equal(guards[0], ThrottlerGuard);
  });

  it('rute_terautentikasi_tidak_dibatasi', () => {
    const auth = AuthController.prototype as unknown as Record<string, unknown>;
    // refresh: dipanggil dari server Next (satu IP untuk semua pengguna), sengaja tidak dibatasi.
    for (const name of ['refresh', 'me', 'myContact', 'updateMe', 'deleteMe']) {
      assert.ok(!guardsOf(auth[name]).includes(ThrottlerGuard), `${name} tidak dibatasi`);
    }
  });

  it('login_melewati_batas_mendapat_429_dan_rute_lain_berhitungan_sendiri', async () => {
    const post = (path: string) =>
      fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then((r) => r.status);
    const statuses: number[] = [];
    for (let i = 0; i < AUTH_THROTTLE.login.limit + 3; i += 1) statuses.push(await post('/auth/login'));
    assert.ok(
      statuses.slice(0, AUTH_THROTTLE.login.limit).every((s) => s === 201),
      `sampai batas: 201 (${statuses.join(',')})`
    );
    assert.ok(
      statuses.slice(AUTH_THROTTLE.login.limit).every((s) => s === 429),
      `melewati batas: 429 (${statuses.join(',')})`
    );
    assert.equal(await post('/auth/register'), 201, 'daftar belum terkena batas login');
  });

  // L15: penghitung login per (IP + email): ganti akun sah dari satu IP tidak ikut terkunci, tebak sandi satu akun tetap dibatasi.
  it('login_dihitung_per_ip_dan_email_akun_lain_tidak_ikut_429', async () => {
    const login = (email: string) =>
      fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email })
      }).then((r) => r.status);
    const a: number[] = [];
    for (let i = 0; i < AUTH_THROTTLE.login.limit + 2; i += 1) a.push(await login('akun-a@example.test'));
    assert.deepEqual(a.slice(-2), [429, 429], `akun A terkena batas (${a.join(',')})`);
    for (const email of ['akun-b@example.test', 'akun-c@example.test', 'akun-d@example.test']) {
      assert.equal(await login(email), 201, `${email} tidak ikut terkena batas akun A`);
    }
    assert.equal(await login('AKUN-A@example.test'), 429, 'huruf besar tidak menghindari batas');
  });

  // RGA02: pesan 429 berbahasa Indonesia dan menyebut lama menunggu, bukan "ThrottlerException: Too Many Requests".
  it('pesan_429_berbahasa_indonesia', async () => {
    let res: Response | null = null;
    for (let i = 0; i <= AUTH_THROTTLE.verifyOtp.limit; i += 1) {
      res = await fetch(`${base}/auth/verify-otp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    }
    assert.equal(res?.status, 429);
    const body = (await res!.json()) as { message?: string };
    assert.match(body.message ?? '', /^Terlalu banyak percobaan\. Coba lagi dalam \d+ detik\.$/, body.message);
  });
});
