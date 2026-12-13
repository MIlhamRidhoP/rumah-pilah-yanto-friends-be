import { ThrottlerModule } from '@nestjs/throttler';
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

export function authThrottlerModule() {
  return ThrottlerModule.forRoot({ throttlers: [{ ttl: PER_MINUTE, limit: AUTH_THROTTLE.login.limit }], errorMessage: throttleMessage });
}
