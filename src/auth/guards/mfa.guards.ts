import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { AuthUser } from '@green-community/types';
import { extractBearer } from '../../common/http/extract-bearer';
import { MFA_SCOPE_CHALLENGE, MFA_SCOPE_ENROLL } from '../mfa.constants';
import { MfaService } from '../mfa.service';

interface MfaRequest {
  headers: Record<string, string | string[] | undefined>;
  mfaUserId?: string;
  enrollUserId?: string;
  enrollVia?: 'session' | 'mfa_token';
}

/** Accepts only a valid `mfa_challenge` bridge token (the login-time second factor step). */
@Injectable()
export class MfaChallengeGuard implements CanActivate {
  constructor(private readonly mfa: MfaService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<MfaRequest>();
    const token = extractBearer(req);
    if (!token) throw new UnauthorizedException('Token verifikasi tidak ada');
    req.mfaUserId = this.mfa.verifyMfaToken(token, MFA_SCOPE_CHALLENGE);
    return true;
  }
}

/**
 * Enrollment can be reached two ways, both carrying a token signed with JWT_ACCESS_SECRET:
 *  - a normal access token — the user is already logged in and opting in from settings
 *  - an `mfa_enroll` bridge token — an admin forced to enroll before their first session
 */
@Injectable()
export class MfaEnrollGuard implements CanActivate {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<MfaRequest>();
    const token = extractBearer(req);
    if (!token) throw new UnauthorizedException('Autentikasi diperlukan');

    let payload: { sub?: string; scope?: string; user?: AuthUser };
    try {
      payload = this.jwt.verify(token, { secret: this.config.get<string>('JWT_ACCESS_SECRET') });
    } catch {
      throw new UnauthorizedException('Autentikasi tidak valid');
    }

    if (payload.sub && payload.user && !payload.scope) {
      req.enrollUserId = payload.sub;
      req.enrollVia = 'session';
      return true;
    }
    if (payload.sub && payload.scope === MFA_SCOPE_ENROLL) {
      req.enrollUserId = payload.sub;
      req.enrollVia = 'mfa_token';
      return true;
    }
    throw new UnauthorizedException('Autentikasi tidak valid');
  }
}
