import { ExecutionContext, ForbiddenException, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import type { AuthUser } from '@green-community/types';

export const ALLOW_MUST_CHANGE_PASSWORD = 'allowMustChangePassword';

/** Menandai endpoint ber-JWT yang tetap boleh dipakai saat `mustChangePassword` masih true (me, change-password, logout). */
export const AllowMustChangePassword = () => SetMetadata(ALLOW_MUST_CHANGE_PASSWORD, true);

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
    return authed;
  }
}
