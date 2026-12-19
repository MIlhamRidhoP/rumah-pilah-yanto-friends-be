import { ExecutionContext, ForbiddenException, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import type { AuthUser } from '@green-community/types';

export const ALLOW_MUST_CHANGE_PASSWORD = 'allowMustChangePassword';

/** Menandai endpoint ber-JWT yang tetap boleh dipakai saat `mustChangePassword` masih true (me, change-password, logout). */
export const AllowMustChangePassword = () => SetMetadata(ALLOW_MUST_CHANGE_PASSWORD, true);

/** Pesan baku untuk anggota yang keanggotaannya dinonaktifkan Pengurus (keputusan pemilik 17 Des, 3a). */
export const PESAN_ANGGOTA_NONAKTIF =
  'Keanggotaan Anda di komunitas ini sedang dinonaktifkan Pengurus. Saldo tetap aman; hubungi Pengurus.';

/**
 * R5: ALLOWLIST rute tulis untuk pengguna yang SEMUA keanggotaannya nonaktif. Selain daftar ini, setiap POST/PUT/PATCH/DELETE ditolak
 * 403 MEMBERSHIP_INACTIVE (default tertutup: rute tulis baru otomatis terblokir). Isinya hanya urusan akun pribadi dan jalan keluar:
 *  - /auth/* (logout, refresh, change-password, PATCH me, mfa, sesi);
 *  - /media/upload (MediaController sendiri membatasi folder `avatars`; folder lain ditolak dengan MEMBERSHIP_INACTIVE);
 *  - /notifications/* (tandai dibaca);
 *  - /komunitas/invitations/:id/respond, POST /komunitas/:id/join-requests, DELETE /komunitas/:id/join-requests/mine: boleh bergabung
 *    ke komunitas lain (komunitas yang menonaktifkan tetap ditolak lewat cek komunitasId di bawah);
 *  - /komunitas/register*, /komunitas/resubmit*: mendaftarkan komunitas sendiri.
 * Belum ada rute langganan push atau preferensi notifikasi di controller mana pun; bila ditambah, tambahkan di sini.
 */
const POLA_TULIS_DIIZINKAN: RegExp[] = [
  /^\/auth(\/|$)/,
  /^\/media\/upload$/,
  /^\/notifications(\/|$)/,
  /^\/komunitas\/invitations\/[^/]+\/respond$/,
  /^\/komunitas\/join-requests(\/|$)/,
  /^\/komunitas\/[^/]+\/join-requests$/,
  /^\/komunitas\/[^/]+\/join-requests\/mine$/,
  /^\/komunitas\/register(\/|$)/,
  /^\/komunitas\/resubmit(\/|$)/
];

/** Normalisasi path: buang query/hash, awalan /api, `//` ganda, trailing slash, lalu huruf kecil (Express mencocokkan rute tanpa peduli huruf). */
export function normalisasiPathRute(raw: string): string {
  let path = (raw ?? '').split('?')[0].split('#')[0].toLowerCase();
  path = path.replace(/\/{2,}/g, '/');
  path = path.replace(/^\/api(?=\/|$)/, '');
  path = path.replace(/\/+$/, '');
  return path === '' ? '/' : path;
}

/** True bila SEMUA keanggotaan pengguna (non-admin) nonaktif: tidak ada yang aktif, minimal satu nonaktif. */
export function isNonaktifTotal(user: AuthUser): boolean {
  return !user.globalRole && (user.inactiveMemberships ?? []).length > 0 && user.memberships.length === 0;
}

/**
 * Anggota nonaktif boleh masuk dan membaca, tetapi menulis hanya lewat allowlist `POLA_TULIS_DIIZINKAN` (ajukan tarik, lapor setor, tukar hadiah, pesan pasar,
 * daftar event, post feed). Mengembalikan true bila permintaan tulis ini harus ditolak.
 */
export function isTulisAnggotaNonaktif(
  user: AuthUser,
  req: { method?: string; path?: string; originalUrl?: string; params?: Record<string, string>; body?: unknown }
): boolean {
  const inactive = user.inactiveMemberships ?? [];
  if (inactive.length === 0 || user.globalRole) return false;
  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, unknown>;
  const komunitasId = req.params?.komunitasId ?? (typeof body.komunitasId === 'string' ? body.komunitasId : undefined);
  const membershipId = req.params?.membershipId ?? (typeof body.membershipId === 'string' ? body.membershipId : undefined);
  if (komunitasId && inactive.some((m) => m.komunitasId === komunitasId)) return true;
  if (membershipId && inactive.some((m) => m.membershipId === membershipId)) return true;
  if (user.memberships.length === 0) {
    const path = normalisasiPathRute(req.originalUrl ?? req.path ?? '');
    return !POLA_TULIS_DIIZINKAN.some((re) => re.test(path));
  }
  return false;
}

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  constructor(private readonly reflector: Reflector) {
    super();
  }

  // JwtStrategy memuat ulang akun dari DB tiap permintaan, jadi `mustChangePassword` selalu terkini (bukan klaim token).
  handleRequest<TUser = AuthUser>(err: unknown, user: TUser, info: unknown, context: ExecutionContext, status?: unknown): TUser {
    const authed = super.handleRequest(err, user, info, context, status as never) as TUser;
    if ((authed as unknown as AuthUser | null)?.mustChangePassword) {
      const allowed = this.reflector.getAllAndOverride<boolean>(ALLOW_MUST_CHANGE_PASSWORD, [context.getHandler(), context.getClass()]);
      if (!allowed) {
        throw new ForbiddenException({
          message: 'Ganti kata sandi sementara terlebih dahulu.',
          data: { code: 'MUST_CHANGE_PASSWORD' }
        });
      }
    }
    const pengguna = authed as unknown as AuthUser | null;
    const req = typeof context.switchToHttp === 'function' ? context.switchToHttp().getRequest() : undefined;
    if (pengguna && req && isTulisAnggotaNonaktif(pengguna, req)) {
      throw new ForbiddenException({ message: PESAN_ANGGOTA_NONAKTIF, data: { code: 'MEMBERSHIP_INACTIVE' } });
    }
    return authed;
  }
}
