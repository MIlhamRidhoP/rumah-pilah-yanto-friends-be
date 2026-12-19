import { ThrottlerModule } from '@nestjs/throttler';
import { throttleMessage } from '../common/throttle-message';

/**
 * K8: batas unggah gambar per PENGGUNA (bukan per IP): 30 unggahan per 60 detik. Dipasang di MediaController setelah JwtAuthGuard, jadi
 * pelacaknya adalah id pengguna. Penghitung di memori satu proses BE.
 */
export const MEDIA_UPLOAD_THROTTLE = { limit: 30, ttl: 60_000 } as const;

export function mediaThrottlerModule() {
  return ThrottlerModule.forRoot({
    throttlers: [{ ttl: MEDIA_UPLOAD_THROTTLE.ttl, limit: MEDIA_UPLOAD_THROTTLE.limit }],
    errorMessage: throttleMessage
  });
}

/** Pelacak batas unggah: id pengguna dari JWT; jatuh ke IP bila entah mengapa tidak ada. */
export function trackerUnggahPengguna(req: Record<string, unknown>): Promise<string> {
  const user = req.user as { id?: string } | undefined;
  return Promise.resolve(user?.id ?? String(req.ip ?? ''));
}
