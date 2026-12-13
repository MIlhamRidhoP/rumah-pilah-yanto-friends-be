import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AUTH_THROTTLE } from './auth-throttle';
import { AuthService } from './auth.service';
import { deviceContextFromRequest } from './device-context';
import { EnrollUserId, EnrollVia, MfaUserId } from './decorators/mfa.decorators';
import { MfaCodeDto } from './dto/mfa-code.dto';
import { MfaChallengeGuard, MfaEnrollGuard } from './guards/mfa.guards';
import { MfaService } from './mfa.service';

@Controller('auth/mfa')
export class MfaController {
  constructor(
    private readonly mfa: MfaService,
    private readonly authService: AuthService
  ) {}

  /** Current session's 2FA state — drives the account-settings panel. */
  @UseGuards(JwtAuthGuard)
  @Get('status')
  status(@CurrentUser() user: AuthUser) {
    return this.mfa.getStatus(user.id);
  }

  @UseGuards(MfaEnrollGuard)
  @Post('enroll/start')
  enrollStart(@EnrollUserId() userId: string) {
    return this.mfa.startEnrollment(userId);
  }

  @UseGuards(MfaEnrollGuard)
  @Post('enroll/confirm')
  async enrollConfirm(@EnrollUserId() userId: string, @EnrollVia() via: 'session' | 'mfa_token', @Body() dto: MfaCodeDto) {
    const { recoveryCodes } = await this.mfa.confirmEnrollment(userId, dto.code);
    // A forced-at-login enrollment has no session yet — mint one now.
    if (via === 'mfa_token') {
      return { recoveryCodes, ...(await this.authService.issueSessionForUser(userId)) };
    }
    return { recoveryCodes };
  }

  // ThrottlerGuard lebih dulu: tebakan dengan token MFA tidak sah pun ikut terhitung.
  @UseGuards(ThrottlerGuard, MfaChallengeGuard)
  @Throttle({ default: AUTH_THROTTLE.mfaVerify })
  @Post('verify')
  async verify(@MfaUserId() userId: string, @Body() dto: MfaCodeDto, @Req() req: Parameters<typeof deviceContextFromRequest>[0]) {
    await this.mfa.verifyChallenge(userId, dto.code);
    return this.authService.issueSessionForUser(userId, deviceContextFromRequest(req));
  }

  @UseGuards(JwtAuthGuard)
  @Post('disable')
  async disable(@CurrentUser() user: AuthUser, @Body() dto: MfaCodeDto) {
    await this.mfa.disable(user.id, dto.code);
    return { disabled: true };
  }

  @UseGuards(JwtAuthGuard)
  @Post('recovery-codes/regenerate')
  regenerate(@CurrentUser() user: AuthUser, @Body() dto: MfaCodeDto) {
    return this.mfa.regenerateRecoveryCodes(user.id, dto.code);
  }
}
