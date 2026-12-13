import { createParamDecorator, ExecutionContext } from '@nestjs/common';

/** userId from a verified `mfa_challenge` token (see MfaChallengeGuard). */
export const MfaUserId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => ctx.switchToHttp().getRequest<{ mfaUserId: string }>().mfaUserId
);

/** userId from either an access token or an `mfa_enroll` token (see MfaEnrollGuard). */
export const EnrollUserId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => ctx.switchToHttp().getRequest<{ enrollUserId: string }>().enrollUserId
);

/** How the enrollment request authenticated — `mfa_token` still needs a session minted. */
export const EnrollVia = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): 'session' | 'mfa_token' =>
    ctx.switchToHttp().getRequest<{ enrollVia: 'session' | 'mfa_token' }>().enrollVia
);
