import { scryptSync } from 'node:crypto';
import { BadRequestException, Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { decryptSecret, encryptSecret } from '../common/crypto/secret-box';
import { PrismaService } from '../prisma/prisma.service';
import { AUTH_ERROR_CODE, coded } from './auth-error-code';
import {
  MFA_LOCK_MINUTES,
  MFA_MAX_FAILED_ATTEMPTS,
  MFA_RECOVERY_CODE_COUNT,
  MFA_SCOPE_CHALLENGE,
  MFA_SCOPE_ENROLL,
  MFA_TOKEN_TTL
} from './mfa.constants';
import {
  buildOtpauthUri,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  verifyRecoveryCode,
  verifyTotpToken
} from './mfa.crypto';

export type MfaScope = typeof MFA_SCOPE_ENROLL | typeof MFA_SCOPE_CHALLENGE;

export interface MfaStatus {
  enabled: boolean;
  enabledAt: string | null;
  /**
   * Retained for API compatibility. 2FA is opt-in for every account now, admins included,
   * so this is always false — no account is barred from self-disabling.
   */
  mandatory: boolean;
  recoveryCodesRemaining: number;
}

@Injectable()
export class MfaService {
  private readonly logger = new Logger(MfaService.name);
  private readonly encryptionKey: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService
  ) {
    this.encryptionKey = this.resolveEncryptionKey();
  }

  // ---- login-bridge token ----------------------------------------------------

  issueMfaToken(userId: string, scope: MfaScope): string {
    return this.jwt.sign({ sub: userId, scope }, { secret: this.config.get<string>('JWT_ACCESS_SECRET'), expiresIn: MFA_TOKEN_TTL });
  }

  /** Returns the userId carried by a valid MFA bridge token of the expected scope. */
  verifyMfaToken(token: string, expectedScope: MfaScope): string {
    let payload: { sub?: string; scope?: string };
    try {
      payload = this.jwt.verify(token, { secret: this.config.get<string>('JWT_ACCESS_SECRET') });
    } catch {
      throw coded(UnauthorizedException, 'Sesi verifikasi tidak valid atau sudah kedaluwarsa', AUTH_ERROR_CODE.MFA_SESSION_INVALID);
    }
    if (!payload.sub || payload.scope !== expectedScope) {
      throw coded(UnauthorizedException, 'Sesi verifikasi tidak valid', AUTH_ERROR_CODE.MFA_SESSION_INVALID);
    }
    return payload.sub;
  }

  // ---- enrollment ----------------------------------------------------------

  /** Creates (or replaces) a pending TOTP secret and returns provisioning data. */
  async startEnrollment(userId: string): Promise<{ secret: string; otpauthUri: string }> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { email: true, totpEnabledAt: true }
    });
    if (user.totpEnabledAt) {
      throw new BadRequestException('Verifikasi dua langkah sudah aktif. Nonaktifkan dulu untuk mengganti perangkat.');
    }

    const secret = generateTotpSecret();
    await this.prisma.user.update({
      where: { id: userId },
      data: { totpSecret: encryptSecret(secret, this.encryptionKey) }
    });
    return { secret, otpauthUri: buildOtpauthUri(secret, user.email) };
  }

  /** Confirms the pending secret with a live code, activates MFA, returns fresh recovery codes. */
  async confirmEnrollment(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { totpSecret: true, totpEnabledAt: true }
    });
    if (user.totpEnabledAt) throw new BadRequestException('Verifikasi dua langkah sudah aktif');
    if (!user.totpSecret) throw new BadRequestException('Mulai pendaftaran verifikasi dua langkah terlebih dahulu');

    if (!verifyTotpToken(this.decrypt(user.totpSecret), code)) {
      throw coded(UnauthorizedException, 'Kode verifikasi salah', AUTH_ERROR_CODE.MFA_CODE_INVALID);
    }

    const recoveryCodes = generateRecoveryCodes(MFA_RECOVERY_CODE_COUNT);
    await this.prisma.$transaction([
      this.prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
      this.prisma.mfaRecoveryCode.createMany({
        data: recoveryCodes.map((c) => ({ userId, codeHash: hashRecoveryCode(c) }))
      }),
      this.prisma.user.update({
        where: { id: userId },
        data: { totpEnabledAt: new Date(), mfaFailedAttempts: 0, mfaLockedUntil: null }
      })
    ]);
    return { recoveryCodes };
  }

  // ---- login-time challenge ----------------------------------------------------

  /** Verifies a login challenge (TOTP or a one-time recovery code); handles lockout. */
  async verifyChallenge(userId: string, code: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { totpSecret: true, totpEnabledAt: true, mfaFailedAttempts: true, mfaLockedUntil: true }
    });
    if (!user.totpEnabledAt || !user.totpSecret) throw new BadRequestException('Verifikasi dua langkah tidak aktif');
    this.assertNotLocked(user.mfaLockedUntil);

    const totpOk = verifyTotpToken(this.decrypt(user.totpSecret), code);
    const recoveryOk = totpOk ? false : await this.consumeRecoveryCode(userId, code);

    if (!totpOk && !recoveryOk) {
      // UX10: sebut sisa percobaan sebelum kunci, dan lamanya kunci saat percobaan terakhir habis.
      const remaining = await this.registerFailedAttempt(userId, user.mfaFailedAttempts);
      throw remaining > 0
        ? coded(
            UnauthorizedException,
            `Kode verifikasi salah. Sisa ${remaining} percobaan sebelum dikunci ${MFA_LOCK_MINUTES} menit.`,
            AUTH_ERROR_CODE.MFA_CODE_INVALID,
            { attemptsRemaining: remaining }
          )
        : coded(
            UnauthorizedException,
            `Kode verifikasi salah. Terlalu banyak percobaan gagal, verifikasi dikunci ${MFA_LOCK_MINUTES} menit.`,
            AUTH_ERROR_CODE.MFA_LOCKED,
            { retryAfterSeconds: MFA_LOCK_MINUTES * 60 }
          );
    }

    await this.prisma.user.update({
      where: { id: userId },
      data: { mfaFailedAttempts: 0, mfaLockedUntil: null }
    });
  }

  // ---- self-service (already-authenticated session) --------------------------

  async getStatus(userId: string): Promise<MfaStatus> {
    const [user, recoveryCodesRemaining] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { totpEnabledAt: true }
      }),
      this.prisma.mfaRecoveryCode.count({ where: { userId, usedAt: null } })
    ]);
    return {
      enabled: !!user.totpEnabledAt,
      enabledAt: user.totpEnabledAt?.toISOString() ?? null,
      mandatory: false,
      recoveryCodesRemaining
    };
  }

  async disable(userId: string, code: string): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { totpSecret: true, totpEnabledAt: true, mfaLockedUntil: true }
    });
    if (!user.totpEnabledAt || !user.totpSecret) throw new BadRequestException('Verifikasi dua langkah tidak aktif');
    this.assertNotLocked(user.mfaLockedUntil);
    this.assertAppCode(code);
    if (!verifyTotpToken(this.decrypt(user.totpSecret), code)) {
      throw coded(UnauthorizedException, 'Kode verifikasi salah', AUTH_ERROR_CODE.MFA_CODE_INVALID);
    }

    await this.prisma.$transaction([
      this.prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
      this.prisma.user.update({
        where: { id: userId },
        data: { totpSecret: null, totpEnabledAt: null, mfaFailedAttempts: 0, mfaLockedUntil: null }
      })
    ]);
  }

  async regenerateRecoveryCodes(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { totpSecret: true, totpEnabledAt: true, mfaLockedUntil: true }
    });
    if (!user.totpEnabledAt || !user.totpSecret) throw new BadRequestException('Verifikasi dua langkah tidak aktif');
    this.assertNotLocked(user.mfaLockedUntil);
    this.assertAppCode(code);
    if (!verifyTotpToken(this.decrypt(user.totpSecret), code)) {
      throw coded(UnauthorizedException, 'Kode verifikasi salah', AUTH_ERROR_CODE.MFA_CODE_INVALID);
    }

    const recoveryCodes = generateRecoveryCodes(MFA_RECOVERY_CODE_COUNT);
    await this.prisma.$transaction([
      this.prisma.mfaRecoveryCode.deleteMany({ where: { userId } }),
      this.prisma.mfaRecoveryCode.createMany({
        data: recoveryCodes.map((c) => ({ userId, codeHash: hashRecoveryCode(c) }))
      })
    ]);
    return { recoveryCodes };
  }

  // ---- internals ----------------------------------------------------------

  private resolveEncryptionKey(): Buffer {
    const configured = this.config.get<string>('MFA_SECRET_ENCRYPTION_KEY');
    if (configured) {
      const key = Buffer.from(configured, configured.length === 64 ? 'hex' : 'base64');
      if (key.length !== 32) {
        throw new Error('MFA_SECRET_ENCRYPTION_KEY must decode to 32 bytes (64 hex chars, or base64)');
      }
      return key;
    }
    // Production wajib menyetel kunci sendiri: turunan dari JWT_ACCESS_SECRET membuat rahasia TOTP yatim saat rahasia JWT diputar.
    if (this.config.get<string>('NODE_ENV') === 'production') {
      throw new Error('MFA_SECRET_ENCRYPTION_KEY wajib disetel di production (64 hex atau base64 untuk 32 byte)');
    }
    // Dev fallback so local setups work with no extra config. Production MUST set the key
    // explicitly — otherwise rotating JWT_ACCESS_SECRET would silently orphan every stored
    // TOTP secret.
    const jwtSecret = this.config.get<string>('JWT_ACCESS_SECRET') ?? 'insecure-dev-secret';
    this.logger.warn('MFA_SECRET_ENCRYPTION_KEY not set — deriving a key from JWT_ACCESS_SECRET. Set it explicitly in production.');
    return scryptSync(jwtSecret, 'mfa-secret-box-v1', 32);
  }

  private decrypt(stored: string): string {
    try {
      return decryptSecret(stored, this.encryptionKey);
    } catch {
      this.logger.error('Failed to decrypt a stored TOTP secret — MFA_SECRET_ENCRYPTION_KEY mismatch?');
      throw new UnauthorizedException('Konfigurasi verifikasi dua langkah bermasalah, hubungi admin');
    }
  }

  private assertNotLocked(lockedUntil: Date | null): void {
    if (lockedUntil && lockedUntil > new Date()) {
      throw coded(UnauthorizedException, 'Terlalu banyak percobaan gagal. Coba lagi beberapa saat lagi.', AUTH_ERROR_CODE.MFA_LOCKED, {
        retryAfterSeconds: Math.max(1, Math.ceil((lockedUntil.getTime() - Date.now()) / 1000))
      });
    }
  }

  private async consumeRecoveryCode(userId: string, code: string): Promise<boolean> {
    const candidates = await this.prisma.mfaRecoveryCode.findMany({ where: { userId, usedAt: null } });
    for (const candidate of candidates) {
      if (verifyRecoveryCode(code, candidate.codeHash)) {
        // Syarat usedAt null ikut di UPDATE: dua login bersamaan dengan kode yang sama, hanya satu yang berhasil.
        const { count } = await this.prisma.mfaRecoveryCode.updateMany({
          where: { id: candidate.id, usedAt: null },
          data: { usedAt: new Date() }
        });
        return count === 1;
      }
    }
    return false;
  }

  /**
   * UX10: menonaktifkan 2FA dan membuat ulang kode pemulihan hanya menerima kode dari aplikasi authenticator (6 digit). Kode pemulihan
   * (format XXXXX-XXXXX) diberi pesan sendiri, bukan "kode salah", dan tidak dipakai/dihabiskan di sini.
   */
  private assertAppCode(code: string): void {
    if (!/^\d{6}$/.test(code.replace(/\s/g, ''))) {
      throw new BadRequestException(
        'Masukkan kode 6 digit dari aplikasi authenticator. Kode pemulihan hanya dipakai saat masuk bila aplikasi tidak bisa dibuka.'
      );
    }
  }

  /** Mencatat satu percobaan gagal; mengembalikan sisa percobaan sebelum kunci (0 = baru saja dikunci). */
  private async registerFailedAttempt(userId: string, current: number): Promise<number> {
    const next = current + 1;
    const locked = next >= MFA_MAX_FAILED_ATTEMPTS;
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        mfaFailedAttempts: locked ? 0 : next,
        mfaLockedUntil: locked ? new Date(Date.now() + MFA_LOCK_MINUTES * 60_000) : undefined
      }
    });
    return locked ? 0 : MFA_MAX_FAILED_ATTEMPTS - next;
  }
}
