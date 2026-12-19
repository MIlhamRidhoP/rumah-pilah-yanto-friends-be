import { Injectable } from '@nestjs/common';
import { ThrottlerGuard, ThrottlerModule, type ThrottlerRequest } from '@nestjs/throttler';
import { throttleMessage } from '../common/throttle-message';

/**
 * Batas laju jalur auth TANPA login (anti tebak sandi/OTP dan banjir surel), per alamat IP, dihitung PER RUTE, jendela 60 detik.
 * Dipasang per rute lewat `@UseGuards(ThrottlerGuard)` + `@Throttle({ default: AUTH_THROTTLE.x })`; rute terautentikasi (`/auth/me` dst.)
 * tidak dibatasi. `/auth/refresh` sengaja tidak dibatasi: dipanggil dari server Next (satu IP untuk semua pengguna) dan tokennya tidak
 * bisa ditebak. Penghitung ada di memori satu proses BE (tidak dibagi antar instance). Di belakang reverse proxy, alamat yang dihitung
 * adalah `req.ip`: setel `trust proxy` (deploy) agar yang dihitung IP pengunjung, bukan IP proxy (lihat public-throttle.ts).
 * Batas per akun untuk OTP ada terpisah di AuthService (OTP_MAX_FAILED_PER_HOUR).
 */
const PER_MINUTE = 60_000;

export const AUTH_THROTTLE = {
  login: { limit: 10, ttl: PER_MINUTE },
  register: { limit: 5, ttl: PER_MINUTE },
  verifyEmail: { limit: 10, ttl: PER_MINUTE },
  resendVerification: { limit: 5, ttl: PER_MINUTE },
  forgotPassword: { limit: 5, ttl: PER_MINUTE },
  verifyOtp: { limit: 10, ttl: PER_MINUTE },
  resetPassword: { limit: 5, ttl: PER_MINUTE },
  mfaVerify: { limit: 10, ttl: PER_MINUTE }
} as const;

/**
 * Nilai `trust proxy` Express dari env `TRUST_PROXY`. Kosong/'false'/'0'/'true' -> false (bawaan; 'true' ditolak karena memercayai
 * semua hop sehingga `X-Forwarded-For` bisa dipalsukan untuk menghindari batas laju). Angka N > 0 -> percaya N hop proxy.
 * Selain itu (mis. 'loopback' atau daftar CIDR) diteruskan apa adanya ke Express.
 */
export function parseTrustProxy(raw: string | undefined): boolean | number | string {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'false' || v === '0' || v === 'true') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return raw!.trim();
}

export function authThrottlerModule() {
  return ThrottlerModule.forRoot({ throttlers: [{ ttl: PER_MINUTE, limit: AUTH_THROTTLE.login.limit }], errorMessage: throttleMessage });
}

/**
 * L15: login dihitung per (IP + email), jadi berganti beberapa akun sah dari satu IP tidak cepat kena 429, sementara tebak sandi satu akun
 * dari satu IP tetap dibatasi AUTH_THROTTLE.login. Guard berjalan sebelum ValidationPipe: email dibaca mentah dari body lalu dinormalkan.
 */
export function trackerLoginAkun(req: Record<string, unknown>): Promise<string> {
  const body = (req.body ?? {}) as { email?: unknown };
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 254) : '';
  return Promise.resolve(`${String(req.ip ?? '')}|${email}`);
}

/** Batas login per IP untuk SEMUA akun (anti credential stuffing dari satu IP); lebih longgar daripada batas per akun. */
export const LOGIN_PER_IP_LIMIT = 60;

@Injectable()
export class LoginIpThrottlerGuard extends ThrottlerGuard {
  protected async handleRequest(props: ThrottlerRequest): Promise<boolean> {
    return super.handleRequest({
      ...props,
      limit: LOGIN_PER_IP_LIMIT,
      getTracker: (req) => Promise.resolve(String((req as { ip?: string }).ip ?? '')),
      generateKey: (_context, tracker, name) => `login-ip:${tracker}:${name}`
    });
  }
}
