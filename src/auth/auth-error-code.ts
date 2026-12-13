import { HttpException } from '@nestjs/common';

/**
 * Kode galat auth yang bisa dibaca mesin. Bentuk sama dengan `MUST_CHANGE_PASSWORD` (jwt-auth.guard.ts): respons galat memuat
 * `data: { code, ... }`, sementara `message` dan status HTTP tidak berubah. FE boleh memetakan lewat `data.code`, bukan teks pesan.
 */
export const AUTH_ERROR_CODE = {
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  ACCOUNT_SUSPENDED: 'ACCOUNT_SUSPENDED',
  ACCOUNT_INACTIVE: 'ACCOUNT_INACTIVE',
  ACCOUNT_DELETED: 'ACCOUNT_DELETED',
  KOMUNITAS_PENDING: 'KOMUNITAS_PENDING',
  KOMUNITAS_REJECTED: 'KOMUNITAS_REJECTED',
  RATE_LIMITED: 'RATE_LIMITED',
  OTP_INVALID: 'OTP_INVALID',
  EMAIL_ALREADY_VERIFIED: 'EMAIL_ALREADY_VERIFIED',
  EMAIL_TAKEN: 'EMAIL_TAKEN',
  PHONE_TAKEN: 'PHONE_TAKEN',
  RESET_TOKEN_INVALID: 'RESET_TOKEN_INVALID',
  RESET_TOKEN_EXPIRED: 'RESET_TOKEN_EXPIRED',
  MFA_CODE_INVALID: 'MFA_CODE_INVALID',
  MFA_LOCKED: 'MFA_LOCKED',
  MFA_SESSION_INVALID: 'MFA_SESSION_INVALID'
} as const;

export type AuthErrorCode = (typeof AUTH_ERROR_CODE)[keyof typeof AUTH_ERROR_CODE];

/** Membuat pengecualian HTTP dengan `message` lama dan `data.code` (plus rincian opsional, mis. `retryAfterSeconds`). */
export function coded<T extends HttpException>(
  Exception: new (response: { message: string; data: Record<string, unknown> }) => T,
  message: string,
  code: AuthErrorCode,
  extra: Record<string, unknown> = {}
): T {
  return new Exception({ message, data: { code, ...extra } });
}
