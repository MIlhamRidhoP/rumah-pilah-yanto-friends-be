import { Injectable } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import type { AuthUser } from '@green-community/types';

/**
 * Admin A2: JWT opsional untuk rute publik yang berperilaku lain bila pemanggilnya admin (mis. POST /komunitas/register dengan pagar wilayah).
 * Tanpa token atau token tidak valid: lolos sebagai tamu (`req.user` = null), TIDAK menolak. Token valid: `req.user` terisi seperti JwtAuthGuard.
 */
@Injectable()
export class OptionalJwtAuthGuard extends AuthGuard('jwt') {
  handleRequest<TUser = AuthUser>(_err: unknown, user: TUser | false): TUser | null {
    return user || null;
  }
}
