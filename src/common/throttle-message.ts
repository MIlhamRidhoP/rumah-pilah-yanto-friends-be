import type { ExecutionContext } from '@nestjs/common';
import type { ThrottlerLimitDetail } from '@nestjs/throttler';

/**
 * RGA02: pesan 429 untuk semua pembatas laju (auth, publik, Pasar). Bawaan @nestjs/throttler adalah teks Inggris mentah
 * "ThrottlerException: Too Many Requests" yang diteruskan apa adanya ke layar. Waktu tunggu dari penyimpanan throttler (detik).
 */
export function throttleMessage(_context: ExecutionContext, detail: ThrottlerLimitDetail): string {
  const seconds = Math.max(1, Math.ceil(detail.isBlocked ? detail.timeToBlockExpire : detail.timeToExpire));
  return `Terlalu banyak percobaan. Coba lagi dalam ${seconds} detik.`;
}
