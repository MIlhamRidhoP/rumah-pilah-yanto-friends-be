/**
 * Pengujian konfigurasi MailService (dukungan Mailpit tanpa auth di non-production, penolakan tanpa auth di production,
 * penolakan auth parsial, SMTP_SECURE), template email dengan TTL dinamis, serta validasi OTP_TTL_MINUTES & SMTP_SECURE.
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { validateEnv } from '../config/env.validation';
import { fakeConfig } from '../savings/test-support';
import { MailService } from './mail.service';
import { passwordChangedEmail, passwordResetEmail, verificationEmail } from './mail.templates';

const BASE_ENV = {
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/rumahpilah_test',
  JWT_ACCESS_SECRET: 'uji-access-secret',
  JWT_REFRESH_SECRET: 'uji-refresh-secret'
};

describe('MailService configuration', () => {
  it('mengizinkan_smtp_tanpa_auth_di_development_untuk_mailpit', () => {
    const svc = new MailService(
      fakeConfig({
        NODE_ENV: 'development',
        SMTP_HOST: 'localhost',
        SMTP_PORT: '1025',
        SMTP_SECURE: 'false',
        SMTP_USER: '',
        SMTP_PASSWORD: ''
      }) as never
    );
    assert.equal(svc.isConfigured, true);
  });

  it('menolak_smtp_tanpa_auth_di_production', () => {
    const errors: string[] = [];
    const orig = Logger.prototype.error;
    Logger.prototype.error = function (msg: unknown) {
      errors.push(String(msg));
    };
    try {
      const svc = new MailService(
        fakeConfig({
          NODE_ENV: 'production',
          SMTP_HOST: 'smtp.contoh.id',
          SMTP_PORT: '587',
          SMTP_USER: '',
          SMTP_PASSWORD: ''
        }) as never
      );
      assert.equal(svc.isConfigured, false);
      assert.ok(errors.some((e) => e.includes('SMTP tanpa autentikasi ditolak di production')));
    } finally {
      Logger.prototype.error = orig;
    }
  });

  it('menolak_konfigurasi_auth_smtp_parsial', () => {
    const orig = Logger.prototype.error;
    Logger.prototype.error = () => undefined;
    try {
      const onlyUser = new MailService(
        fakeConfig({ NODE_ENV: 'development', SMTP_HOST: 'localhost', SMTP_PORT: '1025', SMTP_USER: 'user' }) as never
      );
      const onlyPass = new MailService(
        fakeConfig({ NODE_ENV: 'development', SMTP_HOST: 'localhost', SMTP_PORT: '1025', SMTP_PASSWORD: 'secret' }) as never
      );
      assert.equal(onlyUser.isConfigured, false);
      assert.equal(onlyPass.isConfigured, false);
    } finally {
      Logger.prototype.error = orig;
    }
  });

  it('menerima_smtp_terautentikasi_di_production', () => {
    const svc = new MailService(
      fakeConfig({
        NODE_ENV: 'production',
        SMTP_HOST: 'smtp.contoh.id',
        SMTP_PORT: '465',
        SMTP_USER: 'noreply@contoh.id',
        SMTP_PASSWORD: 'app-password-uji'
      }) as never
    );
    assert.equal(svc.isConfigured, true);
  });

  it('tidak_terkonfigurasi_bila_smtp_dan_resend_kosong', () => {
    const svc = new MailService(fakeConfig({ NODE_ENV: 'development' }) as never);
    assert.equal(svc.isConfigured, false);
  });
});

describe('Mail templates', () => {
  it('merender_ttl_dinamis_dan_keterangan_sekali_pakai', () => {
    const verify = verificationEmail('482910', 15);
    assert.ok(verify.html.includes('Berlaku 15 menit'));
    assert.ok(verify.html.includes('15 menit'));
    assert.ok(verify.html.includes('satu kali'));
    assert.ok(verify.text.includes('482910'));
    assert.ok(verify.text.includes('15 menit'));

    const reset = passwordResetEmail('739104', 5);
    assert.ok(reset.html.includes('Berlaku 5 menit'));
    assert.ok(reset.html.includes('satu kali'));
    assert.ok(reset.text.includes('739104'));
    assert.ok(reset.text.includes('5 menit'));
  });

  it('email_konfirmasi_ganti_sandi_menyebut_sesi_lama_keluar', () => {
    const changed = passwordChangedEmail();
    assert.ok(changed.html.includes('sesi masuk sebelumnya'));
    assert.ok(changed.text.includes('sesi masuk sebelumnya'));
  });
});

describe('validateEnv OTP & SMTP_SECURE', () => {
  it('default_dan_nilai_valid', () => {
    const def = validateEnv({ ...BASE_ENV });
    assert.equal(def.OTP_TTL_MINUTES, 10);
    assert.equal(def.SMTP_SECURE, undefined);

    const empty = validateEnv({ ...BASE_ENV, OTP_TTL_MINUTES: '', SMTP_SECURE: '' });
    assert.equal(empty.OTP_TTL_MINUTES, 10);
    assert.equal(empty.SMTP_SECURE, undefined);

    const custom = validateEnv({ ...BASE_ENV, OTP_TTL_MINUTES: '7', SMTP_SECURE: 'false' });
    assert.equal(custom.OTP_TTL_MINUTES, 7);
    assert.equal(custom.SMTP_SECURE, 'false');
  });

  it('menolak_nilai_di_luar_rentang_atau_tidak_valid', () => {
    assert.throws(() => validateEnv({ ...BASE_ENV, OTP_TTL_MINUTES: '0' }));
    assert.throws(() => validateEnv({ ...BASE_ENV, OTP_TTL_MINUTES: '61' }));
    assert.throws(() => validateEnv({ ...BASE_ENV, OTP_TTL_MINUTES: 'abc' }));
    assert.throws(() => validateEnv({ ...BASE_ENV, SMTP_SECURE: 'yes' }));
  });
});
