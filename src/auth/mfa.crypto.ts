import { randomBytes } from 'node:crypto';
import { hashPassword, verifyPassword } from '@green-community/database';
import * as OTPAuth from 'otpauth';
import { MFA_ISSUER, TOTP_CONFIG } from './mfa.constants';

/** Fresh 160-bit base32 seed for a new authenticator enrollment. */
export function generateTotpSecret(): string {
  return new OTPAuth.Secret({ size: 20 }).base32;
}

function totp(secret: string, label = 'account'): OTPAuth.TOTP {
  return new OTPAuth.TOTP({
    issuer: MFA_ISSUER,
    label,
    algorithm: TOTP_CONFIG.algorithm,
    digits: TOTP_CONFIG.digits,
    period: TOTP_CONFIG.period,
    secret: OTPAuth.Secret.fromBase32(secret)
  });
}

/** The `otpauth://` URI an authenticator app scans from a QR code. */
export function buildOtpauthUri(secret: string, accountName: string): string {
  return totp(secret, accountName).toString();
}

/** Only for tests / local scripts — the real code is produced on the user's device. */
export function generateTotpToken(secret: string, timestamp: number = Date.now()): string {
  return totp(secret).generate({ timestamp });
}

export function verifyTotpToken(secret: string, token: string, timestamp: number = Date.now()): boolean {
  const trimmed = token.trim();
  if (!/^\d{6}$/.test(trimmed)) return false;
  try {
    return totp(secret).validate({ token: trimmed, timestamp, window: TOTP_CONFIG.window }) !== null;
  } catch {
    return false;
  }
}

// Crockford base32 minus the ambiguous i/l/o/u — readable when written on paper.
const RECOVERY_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

function normalizeRecoveryCode(code: string): string {
  return code.toLowerCase().replace(/[^0-9a-z]/g, '');
}

/** N distinct one-time codes, formatted `xxxxx-xxxxx`. */
export function generateRecoveryCodes(count: number): string[] {
  const codes = new Set<string>();
  while (codes.size < count) {
    const bytes = randomBytes(10);
    let raw = '';
    for (let i = 0; i < 10; i += 1) raw += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
    codes.add(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return [...codes];
}

export function hashRecoveryCode(code: string): string {
  return hashPassword(normalizeRecoveryCode(code));
}

export function verifyRecoveryCode(code: string, hash: string): boolean {
  return verifyPassword(normalizeRecoveryCode(code), hash);
}
