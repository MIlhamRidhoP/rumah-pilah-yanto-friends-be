import { ThrottlerModule } from '@nestjs/throttler';
import { throttleMessage } from '../common/throttle-message';

/**
 * Batas laju jalur TULIS Pasar (kirim pesanan dan ubah status): 30 permintaan per 60 detik per IP, per rute. Tujuannya mencegah satu akun
 * membanjiri notifikasi Pengurus dengan kirim-lalu-batal berulang. Jauh di atas pemakaian wajar; pembacaan tidak dibatasi. Penghitung di memori
 * satu proses; di belakang reverse proxy setel `trust proxy` agar yang dihitung IP pengunjung (lihat public-throttle.ts).
 */
export const MARKET_WRITE_THROTTLE_LIMIT = 30;
export const MARKET_WRITE_THROTTLE_TTL_MS = 60_000;

export function marketThrottlerModule() {
  return ThrottlerModule.forRoot({
    throttlers: [{ ttl: MARKET_WRITE_THROTTLE_TTL_MS, limit: MARKET_WRITE_THROTTLE_LIMIT }],
    errorMessage: throttleMessage
  });
}
