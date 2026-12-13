import { ThrottlerModule } from '@nestjs/throttler';
import { throttleMessage } from '../common/throttle-message';

/**
 * Batas laju untuk endpoint TANPA login (`/api/public/*`): 120 permintaan per 60 detik per alamat IP, dihitung PER RUTE (daftar/pencarian
 * dan detail masing-masing 120). Hanya dipasang lewat `@UseGuards(ThrottlerGuard)` pada pengontrol publik; endpoint terautentikasi dan
 * sisa API tidak dibatasi oleh modul ini. Penghitung ada di memori satu proses BE (tidak dibagi antar instance). Di belakang reverse
 * proxy, alamat IP yang dihitung adalah `req.ip`: setel `trust proxy` (deploy) agar yang dihitung IP pengunjung, bukan IP proxy.
 */
export const PUBLIC_THROTTLE_LIMIT = 120;
export const PUBLIC_THROTTLE_TTL_MS = 60_000;

export function publicThrottlerModule() {
  return ThrottlerModule.forRoot({
    throttlers: [{ ttl: PUBLIC_THROTTLE_TTL_MS, limit: PUBLIC_THROTTLE_LIMIT }],
    errorMessage: throttleMessage
  });
}
