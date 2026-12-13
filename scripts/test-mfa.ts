/**
 * Manual test for the MFA crypto primitives (no Jest configured in this repo).
 * Run: pnpm test:mfa
 */
import assert from 'node:assert/strict';
import { decryptSecret, encryptSecret } from '../src/common/crypto/secret-box';
import {
  buildOtpauthUri,
  generateRecoveryCodes,
  generateTotpSecret,
  generateTotpToken,
  hashRecoveryCode,
  verifyRecoveryCode,
  verifyTotpToken
} from '../src/auth/mfa.crypto';

const KEY = Buffer.alloc(32, 7);
// A fixed instant well clear of a 30s boundary so step arithmetic in the skew
// tests is deterministic (1_700_000_005 % 30 === 25).
const T = 1_700_000_005_000;

let passed = 0;
function test(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    process.exitCode = 1;
    console.error(`  FAIL ${name}`);
    console.error(err instanceof Error ? err.message : err);
  }
}

test('encryptSecret / decryptSecret round-trips', () => {
  const secret = 'JBSWY3DPEHPK3PXP';
  const enc = encryptSecret(secret, KEY);
  assert.notEqual(enc, secret);
  assert.equal(decryptSecret(enc, KEY), secret);
});

test('encryptSecret uses a fresh IV each call', () => {
  const a = encryptSecret('SAME', KEY);
  const b = encryptSecret('SAME', KEY);
  assert.notEqual(a, b);
  assert.equal(decryptSecret(a, KEY), 'SAME');
});

test('decryptSecret throws on a tampered payload', () => {
  const enc = encryptSecret('SECRET', KEY);
  const tampered = `${enc.slice(0, -2)}${enc.endsWith('A') ? 'B' : 'A'}`;
  assert.throws(() => decryptSecret(tampered, KEY));
});

test('decryptSecret throws with the wrong key', () => {
  const enc = encryptSecret('SECRET', KEY);
  assert.throws(() => decryptSecret(enc, Buffer.alloc(32, 9)));
});

test('generateTotpSecret returns a 32-char base32 string, unique per call', () => {
  const s = generateTotpSecret();
  assert.match(s, /^[A-Z2-7]{32}$/);
  assert.notEqual(generateTotpSecret(), s);
});

test('verifyTotpToken accepts a freshly generated token', () => {
  const secret = generateTotpSecret();
  assert.equal(verifyTotpToken(secret, generateTotpToken(secret, T), T), true);
});

test('verifyTotpToken accepts the previous 30s step (clock skew)', () => {
  const secret = generateTotpSecret();
  assert.equal(verifyTotpToken(secret, generateTotpToken(secret, T - 30_000), T), true);
});

test('verifyTotpToken rejects a token two steps old (60s)', () => {
  const secret = generateTotpSecret();
  assert.equal(verifyTotpToken(secret, generateTotpToken(secret, T - 60_000), T), false);
});

test('verifyTotpToken rejects a token 90s old', () => {
  const secret = generateTotpSecret();
  assert.equal(verifyTotpToken(secret, generateTotpToken(secret, T - 90_000), T), false);
});

test('verifyTotpToken rejects a wrong or malformed token', () => {
  const secret = generateTotpSecret();
  assert.equal(verifyTotpToken(secret, '000000', T), false);
  assert.equal(verifyTotpToken(secret, 'abcdef', T), false);
  assert.equal(verifyTotpToken(secret, '', T), false);
});

test('buildOtpauthUri embeds issuer, account and secret', () => {
  const uri = buildOtpauthUri('JBSWY3DPEHPK3PXP', 'admin@rumahpilah.id');
  assert.ok(uri.startsWith('otpauth://totp/'));
  assert.ok(uri.includes('secret=JBSWY3DPEHPK3PXP'));
  assert.ok(uri.includes('issuer=Rumah%20Pilah'));
  assert.ok(uri.includes('admin%40rumahpilah.id'));
});

test('generateRecoveryCodes returns N distinct formatted codes', () => {
  const codes = generateRecoveryCodes(10);
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const code of codes) assert.match(code, /^[0-9a-hjkmnp-tv-z]{5}-[0-9a-hjkmnp-tv-z]{5}$/);
});

test('hashRecoveryCode is one-way; verifyRecoveryCode matches only the right code', () => {
  const [code] = generateRecoveryCodes(1);
  const hash = hashRecoveryCode(code);
  assert.notEqual(hash, code);
  assert.equal(verifyRecoveryCode(code, hash), true);
  assert.equal(verifyRecoveryCode('aaaaa-bbbbb', hash), false);
});

test('verifyRecoveryCode ignores case and separators', () => {
  const [code] = generateRecoveryCodes(1);
  const hash = hashRecoveryCode(code);
  assert.equal(verifyRecoveryCode(`  ${code.toUpperCase().replace('-', '')} `, hash), true);
});

if (process.exitCode) {
  console.error(`\n${passed} passed, some FAILED`);
} else {
  console.log(`\nall ${passed} checks passed`);
}
