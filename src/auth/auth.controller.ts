import { Body, Controller, Delete, Get, Headers, Inject, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { AuthUser } from '@green-community/types';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AllowMustChangePassword, JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AUTH_THROTTLE, LoginIpThrottlerGuard, trackerLoginAkun } from './auth-throttle';
import { AuthService } from './auth.service';
import { deviceContextFromRequest } from './device-context';
import { ChangePasswordDto } from './dto/change-password.dto';
import { DeleteAccountDto } from './dto/delete-account.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { LoginDto } from './dto/login.dto';
import { LogoutDto } from './dto/logout.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { RegisterDto } from './dto/register.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';

@Controller('auth')
export class AuthController {
  constructor(@Inject(AuthService) private readonly authService: AuthService) {}

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: AUTH_THROTTLE.register })
  @Post('register')
  async register(@Body() dto: RegisterDto): Promise<void> {
    await this.authService.register(dto);
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: AUTH_THROTTLE.verifyEmail })
  @Post('verify-email')
  verifyEmail(@Body() dto: VerifyEmailDto, @Req() req: { ip?: string }) {
    return this.authService.verifyEmail(dto.email, dto.otp, req.ip);
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: AUTH_THROTTLE.resendVerification })
  @Post('resend-verification')
  async resendVerification(@Body() dto: ResendVerificationDto): Promise<void> {
    await this.authService.resendVerification(dto.email);
  }

  @UseGuards(LoginIpThrottlerGuard, ThrottlerGuard)
  @Throttle({ default: { ...AUTH_THROTTLE.login, getTracker: trackerLoginAkun } })
  @Post('login')
  login(@Body() dto: LoginDto, @Req() req: Parameters<typeof deviceContextFromRequest>[0]) {
    return this.authService.login(dto.email, dto.password, deviceContextFromRequest(req));
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: AUTH_THROTTLE.forgotPassword })
  @Post('forgot-password')
  async forgotPassword(@Body() dto: ForgotPasswordDto): Promise<void> {
    await this.authService.requestPasswordReset(dto.email);
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: AUTH_THROTTLE.verifyOtp })
  @Post('verify-otp')
  verifyOtp(@Body() dto: VerifyOtpDto, @Req() req: { ip?: string }) {
    return this.authService.verifyOtp(dto.email, dto.otp, req.ip);
  }

  @UseGuards(ThrottlerGuard)
  @Throttle({ default: AUTH_THROTTLE.resetPassword })
  @Post('reset-password')
  async resetPassword(@Body() dto: ResetPasswordDto): Promise<void> {
    await this.authService.resetPassword(dto.resetToken, dto.newPassword);
  }

  // Sengaja TANPA pembatas laju per IP: FE memanggil /auth/refresh dari server Next (src/server/auth/config.ts), jadi semua pengguna
  // terhitung satu IP. Token refresh adalah JWT bertanda tangan (tidak bisa ditebak), jadi tidak ada risiko tebak-paksa di sini.
  @Post('refresh')
  refresh(@Body() dto: RefreshTokenDto, @Req() req: Parameters<typeof deviceContextFromRequest>[0]) {
    return this.authService.refresh(dto.refreshToken, deviceContextFromRequest(req, { explicitOnly: true }));
  }

  // Keputusan tim No. 30 (memperbarui A13): scope 'device' mencabut sesi perangkat ini saja; 'all' (bawaan) mencabut semua perangkat.
  @AllowMustChangePassword()
  @UseGuards(JwtAuthGuard)
  @Post('logout')
  async logout(@CurrentUser() user: AuthUser, @Body() dto?: LogoutDto, @Headers('authorization') authorization?: string): Promise<void> {
    const sessionId = this.authService.extractSessionIdFromBearer(authorization);
    await this.authService.logout(user.id, { scope: dto?.scope, sessionId });
  }

  // Pengurus tahap 4: daftar perangkat yang sedang masuk + keluarkan per perangkat (hanya milik sendiri).
  @UseGuards(JwtAuthGuard)
  @Get('sessions')
  listSessions(@CurrentUser() user: AuthUser, @Headers('authorization') authorization?: string) {
    return this.authService.listDeviceSessions(user.id, this.authService.extractSessionIdFromBearer(authorization));
  }

  @UseGuards(JwtAuthGuard)
  @Post('sessions/logout-others')
  logoutOthers(@CurrentUser() user: AuthUser, @Headers('authorization') authorization?: string) {
    return this.authService.revokeOtherDeviceSessions(user.id, this.authService.extractSessionIdFromBearer(authorization));
  }

  @UseGuards(JwtAuthGuard)
  @Delete('sessions/:id')
  revokeSession(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.authService.revokeDeviceSession(user.id, id);
  }

  @AllowMustChangePassword()
  @UseGuards(JwtAuthGuard)
  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.authService.getMe(user);
  }

  @UseGuards(JwtAuthGuard)
  @Get('me/contact')
  myContact(@CurrentUser() user: AuthUser) {
    return this.authService.getMyContact(user.id);
  }

  @UseGuards(JwtAuthGuard)
  @Patch('me')
  updateMe(@CurrentUser() user: AuthUser, @Body() dto: UpdateProfileDto) {
    return this.authService.updateProfile(user.id, dto);
  }

  // Keputusan tim No. 87: ganti kata sandi sendiri (memverifikasi sandi saat ini dan mencabut sesi lama).
  @AllowMustChangePassword()
  @UseGuards(JwtAuthGuard)
  @Patch('change-password')
  changePassword(@CurrentUser() user: AuthUser, @Body() dto: ChangePasswordDto) {
    return this.authService.changePassword(user.id, dto);
  }

  @UseGuards(JwtAuthGuard)
  @Delete('me')
  deleteMe(@CurrentUser() user: AuthUser, @Body() dto: DeleteAccountDto) {
    return this.authService.deleteAccount(user.id, dto);
  }
}
