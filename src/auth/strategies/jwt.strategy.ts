import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { AuthUser } from '@green-community/types';
import { PrismaService } from '../../prisma/prisma.service';
import { toAuthUser } from '../auth-user.mapper';

interface AccessTokenPayload {
  sub: string;
  // Present on every token issued by AuthService.issueTokens; guarded with `?` so a
  // malformed/legacy token fails the check below rather than throwing on access.
  tokenVersion?: number;
  // Keputusan tim No. 30: id sesi perangkat (UserSession.id) untuk keluar dari satu perangkat saja.
  sid?: string;
  // Token khusus (mis. reset sandi 'password_reset') memakai rahasia yang sama tetapi membawa scope; bukan access token.
  scope?: string;
  user: AuthUser;
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: config.get<string>('JWT_ACCESS_SECRET')
    });
  }

  /**
   * Runs on every authenticated request. The JWT only proves *identity*; authorization
   * data (account status, global role, komunitas memberships) is re-read from the DB
   * here so a suspension, demotion or kick takes effect on the next request instead of
   * lingering until the 15-minute access token expires. `tokenVersion` is the hard kill
   * switch — bumped on password reset, account deletion and every revocation
   * (AuthService.invalidateSessions) — and also invalidates the refresh token.
   *
   * C19: keanggotaan di komunitas yang belum/tidak APPROVED (PENDING, REVIEW, REJECTED) tidak dimuat ke AuthUser (lihat toAuthUser), jadi
   * KomunitasRoleGuard dan pemeriksaan `user.memberships` lain menolaknya untuk semua peran. Komunitas yang disuspend tetap APPROVED (D14).
   */
  async validate(payload: AccessTokenPayload): Promise<AuthUser> {
    // Access token asli tidak pernah punya `scope`. Tolak token ber-scope (reset sandi) supaya tidak dipakai melewati MFA.
    if (payload.scope !== undefined) {
      throw new UnauthorizedException('Token tidak valid untuk akses');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      include: {
        globalRoles: true,
        memberships: { where: { status: 'ACTIVE' }, include: { komunitas: { select: { name: true, verificationStatus: true } } } }
      }
    });

    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Akun tidak aktif atau tidak ditemukan');
    }
    if ((payload.tokenVersion ?? -1) !== user.tokenVersion) {
      throw new UnauthorizedException('Sesi sudah tidak berlaku, silakan masuk kembali');
    }

    if (payload.sid) {
      const session = await this.prisma.userSession.findUnique({
        where: { id: payload.sid },
        select: { userId: true, revokedAt: true }
      });
      if (!session || session.userId !== user.id || session.revokedAt !== null) {
        throw new UnauthorizedException('Sesi di perangkat ini sudah berakhir, silakan masuk kembali');
      }
    }

    return toAuthUser(user);
  }
}
