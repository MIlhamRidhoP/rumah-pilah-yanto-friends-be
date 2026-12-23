import { randomInt, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { hashPassword, Prisma, verifyPassword, VerificationStatus } from '@green-community/database';
import type { AuthUser } from '@green-community/types';
import { toAuthUser, type UserWithRoles } from './auth-user.mapper';
import { emailInsensitive, findUserIdByEmail, normalizeEmail } from '../common/email';
import { MailService } from '../mail/mail.service';
import { isOwnMediaUrlWith, MediaService } from '../media/media.service';
import { PrismaService } from '../prisma/prisma.service';
import { OtpIpLimiter } from './otp-ip-limiter';
import {
  DEV_STATIC_OTP,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_FAILED_PER_HOUR,
  OTP_MAX_FAILED_PER_IP_PER_HOUR,
  OTP_REQUEST_MAX_PER_HOUR,
  OTP_TTL_MINUTES,
  RESET_TOKEN_TTL,
  KOMUNITAS_PHOTO_UPLOAD_SCOPE,
  KOMUNITAS_PHOTO_UPLOAD_TTL
} from './auth.constants';
import { RegisterDto } from './dto/register.dto';
import { AUTH_ERROR_CODE, coded } from './auth-error-code';
import { MFA_SCOPE_CHALLENGE } from './mfa.constants';
import { MfaService } from './mfa.service';
import { getAdminScope } from '../common/super-admin';
import { deviceLabel, maskIp, type DeviceContext } from './device-context';

interface TokenPair {
  accessToken: string;
  refreshToken: string;
  user: AuthUser;
}

/**
 * Password was correct but the account has an authenticator enrolled, so a second factor
 * is still owed. `mfaToken` is a short-lived bridge token the client presents to the
 * `/auth/mfa/*` endpoints. 2FA is opt-in for every account (admins included) — an account
 * that never enrolled is logged in directly, no challenge.
 */
export interface MfaChallengeResponse {
  mfa: 'REQUIRED';
  mfaToken: string;
}

/**
 * Result of a successful OTP check. `tokens` is null when the caller is a pengurus whose
 * komunitas isn't APPROVED yet: the email is verified, but no session is issued until an
 * admin approves — `pendingKomunitas` tells the client to show an "awaiting approval"
 * screen instead of an error.
 */
interface VerifyEmailResult {
  tokens: TokenPair | null;
  /**
   * `submittedAt`: waktu pengajuan terakhir (pengajuan ulang terakhir bila ada, jika tidak `createdAt` komunitas).
   * `rejectionReason`: hanya terisi bila status REJECTED (dan alasan ada). Hanya untuk komunitas milik pengguna yang memverifikasi.
   */
  pendingKomunitas: {
    id: string;
    name: string;
    status: VerificationStatus;
    submittedAt: Date;
    rejectionReason: string | null;
  } | null;
}

/** Alasan penolakan (documents.note, wajib diisi admin sejak C07); null bila tidak ada. */
function rejectionNoteOf(documents: unknown): string | null {
  return documents &&
    typeof documents === 'object' &&
    !Array.isArray(documents) &&
    typeof (documents as { note?: unknown }).note === 'string'
    ? (documents as { note: string }).note.trim() || null
    : null;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  // B-5: percobaan OTP salah per (alur + akun + IP); lihat otp-ip-limiter.ts.
  private readonly otpIpLimiter = new OtpIpLimiter(OTP_MAX_FAILED_PER_IP_PER_HOUR);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly mail: MailService,
    private readonly mfa: MfaService,
    // N9: hapus foto profil lama dari penyimpanan saat diganti/dilepas. Opsional supaya pemakai lama (tes) tetap bisa membuat service.
    @Optional() @Inject(MediaService) private readonly media?: MediaService
  ) {}

  async login(email: string, password: string, device?: DeviceContext): Promise<TokenPair | MfaChallengeResponse> {
    // A06: email tidak peka huruf besar-kecil; akun lama berhuruf besar tetap ditemukan.
    const userId = await findUserIdByEmail(this.prisma, email);
    const user = userId
      ? await this.prisma.user.findUnique({
          where: { id: userId },
          include: {
            globalRoles: true,
            memberships: { include: { komunitas: { select: { name: true, verificationStatus: true } } } }
          }
        })
      : null;

    const invalidCredentials = () => coded(UnauthorizedException, 'Email atau kata sandi salah', AUTH_ERROR_CODE.INVALID_CREDENTIALS);
    if (!user || user.status === 'DELETED' || !verifyPassword(password, user.passwordHash)) {
      // Akun terhapus hanya dibedakan (code ACCOUNT_DELETED) bila sandinya benar; pesan dan status tetap sama dengan sandi salah.
      if (user?.status === 'DELETED' && verifyPassword(password, user.passwordHash)) {
        throw coded(UnauthorizedException, 'Email atau kata sandi salah', AUTH_ERROR_CODE.ACCOUNT_DELETED);
      }
      throw invalidCredentials();
    }
    // RGD09: status akun baru disebut setelah sandi terbukti benar, jadi tidak membocorkan keberadaan akun ke penebak.
    if (user.status === 'SUSPENDED') {
      throw coded(
        UnauthorizedException,
        'Akun Anda sedang disuspend admin, jadi belum bisa masuk. Hubungi admin untuk informasi lebih lanjut.',
        AUTH_ERROR_CODE.ACCOUNT_SUSPENDED
      );
    }
    if (user.status !== 'ACTIVE') {
      throw coded(
        UnauthorizedException,
        'Akun Anda sudah dinonaktifkan admin, jadi belum bisa masuk. Hubungi admin untuk informasi lebih lanjut.',
        AUTH_ERROR_CODE.ACCOUNT_INACTIVE
      );
    }

    const pengurusMembership = user.memberships.find((m) => m.role === 'PENGURUS' && m.status === 'ACTIVE');
    if (pengurusMembership) {
      await this.assertKomunitasApproved(pengurusMembership.komunitasId);
    }

    if (user.mfaLockedUntil && user.mfaLockedUntil > new Date()) {
      throw coded(
        UnauthorizedException,
        'Terlalu banyak percobaan verifikasi gagal. Coba lagi beberapa saat lagi.',
        AUTH_ERROR_CODE.MFA_LOCKED,
        { retryAfterSeconds: Math.max(1, Math.ceil((user.mfaLockedUntil.getTime() - Date.now()) / 1000)) }
      );
    }

    // Second factor is opt-in for everyone, admins included: challenge only accounts that
    // have actually enrolled an authenticator. When owed, hand back a challenge instead of
    // a session — the real tokens are issued by `/auth/mfa/*`. Admins without 2FA get a
    // session directly and can enable it later from Pengaturan.
    if (user.totpEnabledAt) {
      return { mfa: 'REQUIRED', mfaToken: this.mfa.issueMfaToken(user.id, MFA_SCOPE_CHALLENGE) };
    }

    return this.issueTokens(this.toAuthUser(user), user.tokenVersion, undefined, device);
  }

  /**
   * Loads a user and mints a session for them, re-running the same active-account and
   * komunitas-approval gates `login` enforces. Used by the `/auth/mfa/*` endpoints once
   * the second factor has been satisfied.
   */
  async issueSessionForUser(userId: string, device?: DeviceContext): Promise<TokenPair> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        globalRoles: true,
        memberships: { include: { komunitas: { select: { name: true, verificationStatus: true } } } }
      }
    });
    if (!user || user.status !== 'ACTIVE') {
      throw coded(UnauthorizedException, 'Pengguna tidak ditemukan atau tidak aktif', AUTH_ERROR_CODE.ACCOUNT_INACTIVE);
    }

    const pengurusMembership = user.memberships.find((m) => m.role === 'PENGURUS' && m.status === 'ACTIVE');
    if (pengurusMembership) {
      await this.assertKomunitasApproved(pengurusMembership.komunitasId);
    }

    return this.issueTokens(this.toAuthUser(user), user.tokenVersion, undefined, device);
  }

  async register(dto: RegisterDto): Promise<void> {
    // A06: disimpan huruf kecil; duplikat dicek tanpa peduli huruf besar-kecil (termasuk akun lama berhuruf besar).
    const email = normalizeEmail(dto.email);
    const existing = await this.prisma.user.findFirst({
      where: { OR: [{ email: emailInsensitive(email) }, ...(dto.phone ? [{ phone: dto.phone }] : [])] }
    });
    if (existing) {
      const emailTaken = existing.email.toLowerCase() === email;
      throw coded(
        BadRequestException,
        emailTaken ? 'Email sudah terdaftar' : 'Nomor telepon sudah terdaftar',
        emailTaken ? AUTH_ERROR_CODE.EMAIL_TAKEN : AUTH_ERROR_CODE.PHONE_TAKEN
      );
    }

    // The account starts unverified and only becomes verified once the emailed OTP is
    // confirmed via verifyEmail(). Login itself doesn't gate on emailVerifiedAt, so an
    // undelivered email never locks someone out of their new account.
    let user;
    try {
      user = await this.prisma.user.create({
        data: {
          email,
          name: dto.name,
          phone: dto.phone,
          passwordHash: hashPassword(dto.password)
        }
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const dupe = await this.prisma.user.findFirst({
          where: { OR: [{ email: emailInsensitive(email) }, ...(dto.phone ? [{ phone: dto.phone }] : [])] },
          select: { email: true }
        });
        const target = Array.isArray(err.meta?.target) ? err.meta.target.join(',') : String(err.meta?.target ?? '');
        const emailTaken = dupe ? dupe.email.toLowerCase() === email : target.includes('email') || !target.includes('phone');
        throw coded(
          BadRequestException,
          emailTaken ? 'Email sudah terdaftar' : 'Nomor telepon sudah terdaftar',
          emailTaken ? AUTH_ERROR_CODE.EMAIL_TAKEN : AUTH_ERROR_CODE.PHONE_TAKEN
        );
      }
      throw err;
    }

    await this.issueEmailVerificationOtp(user.id, user.email);
  }

  async verifyEmail(email: string, otp: string, ip?: string): Promise<VerifyEmailResult> {
    // Sengaja satu kode untuk semua penyebab (salah, kedaluwarsa, habis percobaan, email tak dikenal): membedakannya membuka enumerasi email.
    const invalidOtp = () =>
      coded(UnauthorizedException, 'Kode verifikasi tidak valid atau sudah kedaluwarsa', AUTH_ERROR_CODE.OTP_INVALID);

    const userId = await findUserIdByEmail(this.prisma, email);
    if (!userId) throw invalidOtp();
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        globalRoles: true,
        memberships: { include: { komunitas: { select: { name: true, verificationStatus: true } } } }
      }
    });
    if (!user || user.status !== 'ACTIVE') throw invalidOtp();

    // Must NOT hand back a session here: this endpoint authenticates nothing but the OTP,
    // so returning tokens for an already-verified account would let anyone who knows an
    // email address sign in as that user with an arbitrary code.
    if (user.emailVerifiedAt) {
      throw coded(BadRequestException, 'Email sudah terverifikasi, silakan masuk', AUTH_ERROR_CODE.EMAIL_ALREADY_VERIFIED);
    }

    // Batas per akun (A05): jumlah percobaan salah di semua kode satu jam terakhir, bukan hanya kode yang sedang berlaku.
    const failedLastHour = await this.prisma.emailVerificationOtp.aggregate({
      where: { userId: user.id, createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) } },
      _sum: { attempts: true }
    });
    if ((failedLastHour._sum.attempts ?? 0) >= OTP_MAX_FAILED_PER_HOUR) throw invalidOtp();
    // Batas per (akun + IP): ditolak tanpa menyentuh hitungan OTP, supaya satu IP tidak bisa menghanguskan OTP milik akun lain.
    const ipKey = ip ? `verify:${user.id}:${ip}` : null;
    if (ipKey && this.otpIpLimiter.terkunci(ipKey)) throw invalidOtp();

    const record = await this.prisma.emailVerificationOtp.findFirst({
      where: { userId: user.id, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' }
    });
    if (!record) throw invalidOtp();

    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await this.prisma.emailVerificationOtp.updateMany({ where: { id: record.id, consumedAt: null }, data: { consumedAt: new Date() } });
      throw invalidOtp();
    }

    if (!verifyPassword(otp, record.otpHash)) {
      await this.prisma.emailVerificationOtp.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
      if (ipKey) this.otpIpLimiter.catatGagal(ipKey);
      throw invalidOtp();
    }

    // Konsumsi atomik: cegah pemakaian ulang OTP oleh dua permintaan paralel.
    const consumed = await this.prisma.emailVerificationOtp.updateMany({
      where: { id: record.id, consumedAt: null },
      data: { consumedAt: new Date() }
    });
    if (consumed.count !== 1) throw invalidOtp();
    const verifiedUser = await this.prisma.user.update({
      where: { id: user.id },
      data: { emailVerifiedAt: new Date() },
      include: {
        globalRoles: true,
        memberships: { include: { komunitas: { select: { name: true, verificationStatus: true } } } }
      }
    });

    // The email is verified and persisted at this point. A pengurus still can't get a
    // session until an admin approves their komunitas (the same gate login enforces), but
    // that isn't a failure of this step — return a structured "pending" result so the
    // client can show an "awaiting approval" screen instead of a red "invalid code" error.
    const pengurusMembership = verifiedUser.memberships.find((m) => m.role === 'PENGURUS' && m.status === 'ACTIVE');
    if (pengurusMembership) {
      const komunitas = await this.prisma.komunitas.findUnique({
        where: { id: pengurusMembership.komunitasId },
        select: { id: true, name: true, verificationStatus: true, documents: true, createdAt: true }
      });
      if (komunitas && komunitas.verificationStatus !== VerificationStatus.APPROVED) {
        // Pengajuan ulang tidak punya kolom sendiri; jejak audit KOMUNITAS_RESUBMITTED menyimpan waktunya.
        const resubmitted = await this.prisma.auditLog.findFirst({
          where: { entityType: 'Komunitas', entityId: komunitas.id, action: 'KOMUNITAS_RESUBMITTED' },
          orderBy: { createdAt: 'desc' },
          select: { createdAt: true }
        });
        return {
          tokens: null,
          pendingKomunitas: {
            id: komunitas.id,
            name: komunitas.name,
            status: komunitas.verificationStatus,
            submittedAt: resubmitted?.createdAt ?? komunitas.createdAt,
            rejectionReason: komunitas.verificationStatus === VerificationStatus.REJECTED ? rejectionNoteOf(komunitas.documents) : null
          }
        };
      }
    }

    // Jangan terbitkan token sesi penuh bila akun memakai MFA (harus tetap melewati challenge saat login).
    if (verifiedUser.totpEnabledAt || (verifiedUser.mfaLockedUntil && verifiedUser.mfaLockedUntil > new Date())) {
      return { tokens: null, pendingKomunitas: null };
    }

    return { tokens: await this.issueTokens(this.toAuthUser(verifiedUser), verifiedUser.tokenVersion), pendingKomunitas: null };
  }

  async resendVerification(email: string): Promise<void> {
    const userId = await findUserIdByEmail(this.prisma, email);
    const user = userId ? await this.prisma.user.findUnique({ where: { id: userId } }) : null;
    if (!user || user.status === 'DELETED' || user.emailVerifiedAt) return;

    await this.issueEmailVerificationOtp(user.id, user.email);
  }

  /**
   * Kode OTP statis (DEV_STATIC_OTP) hanya bila ALLOW_STATIC_OTP=true dinyalakan eksplisit, email belum dikonfigurasi,
   * dan NODE_ENV bukan production. Selain itu kode selalu acak, supaya repo publik tidak membuka jalan ambil alih
   * akun lewat kode yang tertulis di sumber (deploy yang lupa menyetel NODE_ENV tetap aman).
   */
  private buatOtp(): string {
    const izinStatis = this.config.get<string>('ALLOW_STATIC_OTP') === 'true' && this.config.get<string>('NODE_ENV') !== 'production';
    if (this.mail.isConfigured || !izinStatis) return randomInt(100000, 1000000).toString();
    return DEV_STATIC_OTP;
  }

  private otpTtlMinutes(): number {
    const raw = Number(this.config.get<number | string>('OTP_TTL_MINUTES'));
    return Number.isInteger(raw) && raw >= 1 && raw <= 60 ? raw : OTP_TTL_MINUTES;
  }

  /** Public so komunitas registration can reuse the same rate limiting and OTP hashing. */
  async issueEmailVerificationOtp(userId: string, email: string): Promise<void> {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recentCount = await this.prisma.emailVerificationOtp.count({
      where: { userId, createdAt: { gte: oneHourAgo } }
    });
    if (recentCount >= OTP_REQUEST_MAX_PER_HOUR) return;

    const otp = this.buatOtp();
    const otpHash = hashPassword(otp);
    const ttlMinutes = this.otpTtlMinutes();
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);

    // Kode lama yang belum terpakai batal begitu kode baru dibuat (A05), supaya tiap permintaan tidak menambah kode yang bisa ditebak.
    await this.prisma.$transaction([
      this.prisma.emailVerificationOtp.updateMany({ where: { userId, consumedAt: null }, data: { consumedAt: new Date() } }),
      this.prisma.emailVerificationOtp.create({ data: { userId, otpHash, expiresAt } })
    ]);

    try {
      await this.mail.sendVerificationEmail(email, otp, ttlMinutes);
    } catch (err) {
      this.logger.error(`Failed to send verification email to ${email}`, err instanceof Error ? err.stack : undefined);
    }
  }

  async requestPasswordReset(email: string): Promise<void> {
    const userId = await findUserIdByEmail(this.prisma, email);
    const user = userId ? await this.prisma.user.findUnique({ where: { id: userId } }) : null;
    if (!user || user.status === 'DELETED') return;

    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recentCount = await this.prisma.passwordResetOtp.count({
      where: { userId: user.id, createdAt: { gte: oneHourAgo } }
    });
    if (recentCount >= OTP_REQUEST_MAX_PER_HOUR) return;

    const otp = this.buatOtp();
    const otpHash = hashPassword(otp);
    const ttlMinutes = this.otpTtlMinutes();
    const expiresAt = new Date(Date.now() + ttlMinutes * 60 * 1000);

    // Kode lama yang belum terpakai batal begitu kode baru dibuat (A05).
    await this.prisma.$transaction([
      this.prisma.passwordResetOtp.updateMany({ where: { userId: user.id, consumedAt: null }, data: { consumedAt: new Date() } }),
      this.prisma.passwordResetOtp.create({ data: { userId: user.id, otpHash, expiresAt } })
    ]);

    try {
      await this.mail.sendOtpEmail(user.email, otp, ttlMinutes);
    } catch (err) {
      this.logger.error(`Failed to send OTP email to ${user.email}`, err instanceof Error ? err.stack : undefined);
    }
  }

  async verifyOtp(email: string, otp: string, ip?: string): Promise<{ resetToken: string }> {
    // Satu kode untuk semua penyebab, lihat verifyEmail.
    const invalidOtp = () => coded(UnauthorizedException, 'Kode OTP tidak valid atau sudah kedaluwarsa', AUTH_ERROR_CODE.OTP_INVALID);

    const userId = await findUserIdByEmail(this.prisma, email);
    const user = userId ? await this.prisma.user.findUnique({ where: { id: userId } }) : null;
    if (!user || user.status === 'DELETED') throw invalidOtp();

    // Batas per akun (A05): jumlah percobaan salah di semua kode satu jam terakhir.
    const failedLastHour = await this.prisma.passwordResetOtp.aggregate({
      where: { userId: user.id, createdAt: { gte: new Date(Date.now() - 60 * 60 * 1000) } },
      _sum: { attempts: true }
    });
    if ((failedLastHour._sum.attempts ?? 0) >= OTP_MAX_FAILED_PER_HOUR) throw invalidOtp();
    // Batas per (akun + IP): ditolak tanpa menyentuh hitungan OTP, supaya satu IP tidak bisa mengunci reset sandi korban.
    const ipKey = ip ? `reset:${user.id}:${ip}` : null;
    if (ipKey && this.otpIpLimiter.terkunci(ipKey)) throw invalidOtp();

    const record = await this.prisma.passwordResetOtp.findFirst({
      where: { userId: user.id, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' }
    });
    if (!record) throw invalidOtp();

    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      await this.prisma.passwordResetOtp.updateMany({ where: { id: record.id, consumedAt: null }, data: { consumedAt: new Date() } });
      throw invalidOtp();
    }

    if (!verifyPassword(otp, record.otpHash)) {
      await this.prisma.passwordResetOtp.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
      if (ipKey) this.otpIpLimiter.catatGagal(ipKey);
      throw invalidOtp();
    }

    // Konsumsi atomik: cegah pemakaian ulang OTP oleh dua permintaan paralel.
    const consumed = await this.prisma.passwordResetOtp.updateMany({
      where: { id: record.id, consumedAt: null },
      data: { consumedAt: new Date() }
    });
    if (consumed.count !== 1) throw invalidOtp();

    const resetToken = this.jwt.sign(
      // tokenVersion membuat token sekali pakai (A01): resetPassword menaikkan tokenVersion, jadi token yang sama tidak lolos lagi.
      { sub: user.id, scope: 'password_reset', tokenVersion: user.tokenVersion },
      { secret: this.config.get<string>('JWT_ACCESS_SECRET'), expiresIn: RESET_TOKEN_TTL }
    );
    return { resetToken };
  }

  /**
   * A07: token yang mengikat unggah foto pendaftaran ke pendaftar komunitas. Tanpa `tokenVersion`, jadi JwtStrategy menolaknya
   * sebagai token akses; scope dan komunitasId diperiksa di verifyKomunitasPhotoUploadToken.
   */
  issueKomunitasPhotoUploadToken(komunitasId: string, userId: string): string {
    return this.jwt.sign(
      { sub: userId, scope: KOMUNITAS_PHOTO_UPLOAD_SCOPE, komunitasId },
      { secret: this.config.get<string>('JWT_ACCESS_SECRET'), expiresIn: KOMUNITAS_PHOTO_UPLOAD_TTL }
    );
  }

  verifyKomunitasPhotoUploadToken(token: string | null | undefined, komunitasId: string): void {
    const invalid = () => new UnauthorizedException('Sesi unggah foto tidak valid atau sudah kedaluwarsa');
    if (!token) throw invalid();
    let payload: { scope?: string; komunitasId?: string };
    try {
      payload = this.jwt.verify(token, { secret: this.config.get<string>('JWT_ACCESS_SECRET') });
    } catch {
      throw invalid();
    }
    if (payload.scope !== KOMUNITAS_PHOTO_UPLOAD_SCOPE || payload.komunitasId !== komunitasId) throw invalid();
  }

  async resetPassword(resetToken: string, newPassword: string): Promise<void> {
    const message = 'Tautan reset kata sandi tidak valid atau sudah kedaluwarsa';
    const invalidToken = () => coded(UnauthorizedException, message, AUTH_ERROR_CODE.RESET_TOKEN_INVALID);

    let payload: { sub: string; scope?: string; tokenVersion?: number };
    try {
      payload = this.jwt.verify(resetToken, { secret: this.config.get<string>('JWT_ACCESS_SECRET') });
    } catch (err) {
      // Token kedaluwarsa ditandatangani server ini, jadi membedakannya tidak membuka informasi tentang akun.
      if (err instanceof Error && err.name === 'TokenExpiredError') {
        throw coded(UnauthorizedException, message, AUTH_ERROR_CODE.RESET_TOKEN_EXPIRED);
      }
      throw invalidToken();
    }
    if (payload.scope !== 'password_reset' || typeof payload.tokenVersion !== 'number') throw invalidToken();

    const user = await this.prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || user.status === 'DELETED') throw invalidToken();

    // Bersyarat pada tokenVersion di token: atomik, jadi dua pemakaian bersamaan pun hanya satu yang menulis.
    // Sekaligus cabut seluruh baris UserSession aktif agar daftar perangkat tetap konsisten dengan tokenVersion.
    const { count } = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.user.updateMany({
        where: { id: user.id, tokenVersion: payload.tokenVersion },
        data: { passwordHash: hashPassword(newPassword), tokenVersion: { increment: 1 }, mustChangePassword: false }
      });
      if (updated.count === 1) {
        await tx.userSession.updateMany({
          where: { userId: user.id, revokedAt: null },
          data: { revokedAt: new Date() }
        });
      }
      return updated;
    });
    if (count !== 1) throw invalidToken();

    try {
      await this.mail.sendPasswordChangedEmail(user.email);
    } catch (err) {
      this.logger.error(`Failed to send password-changed email to ${user.email}`, err instanceof Error ? err.stack : undefined);
    }
  }

  async refresh(refreshToken: string, device?: DeviceContext): Promise<TokenPair> {
    let payload: { sub: string; tokenVersion: number; sid?: string; familyId?: string };
    try {
      payload = this.jwt.verify(refreshToken, { secret: this.config.get<string>('JWT_REFRESH_SECRET') });
    } catch {
      throw new UnauthorizedException('Refresh token tidak valid');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      include: {
        globalRoles: true,
        memberships: { include: { komunitas: { select: { name: true, verificationStatus: true } } } }
      }
    });

    if (!user || user.status !== 'ACTIVE') {
      throw new UnauthorizedException('Pengguna tidak ditemukan atau tidak aktif');
    }

    if (payload.tokenVersion !== user.tokenVersion) {
      throw new UnauthorizedException('Refresh token tidak valid');
    }

    const pengurusMembership = user.memberships.find((m) => m.role === 'PENGURUS' && m.status === 'ACTIVE');
    if (pengurusMembership) {
      await this.assertKomunitasApproved(pengurusMembership.komunitasId);
    }

    // Keputusan tim No. 30: verifikasi & rotasi sesi per perangkat.
    if (payload.sid) {
      const session = await this.prisma.userSession.findUnique({ where: { id: payload.sid } });
      if (!session || session.userId !== user.id || session.revokedAt !== null || session.expiresAt <= new Date()) {
        throw new UnauthorizedException('Refresh token tidak valid');
      }
      if (session.replacedById !== null) {
        // Pemakaian ulang refresh token lama: cabut seluruh keluarga sesi perangkat ini.
        await this.prisma.userSession.updateMany({
          where: { userId: user.id, familyId: session.familyId, revokedAt: null },
          data: { revokedAt: new Date() }
        });
        throw new UnauthorizedException('Refresh token tidak valid');
      }
      // Label perangkat diwariskan dari sesi lama; header eksplisit dari FE (bila ada) menimpanya.
      return this.issueTokens(
        this.toAuthUser(user),
        user.tokenVersion,
        { familyId: session.familyId, replaceSessionId: session.id },
        { userAgent: device?.userAgent ?? session.userAgent, ip: device?.ip ?? null, ipHint: device?.ip ? undefined : session.ipHint }
      );
    }

    return this.issueTokens(this.toAuthUser(user), user.tokenVersion);
  }

  /**
   * GET /auth/me: AuthUser dari JWT, plus untuk admin global `regionScope` (wilayah tugas Admin Wilayah, null bila Super Admin/tanpa wilayah)
   * dan `isSuperAdmin` (peran atau SUPER_ADMIN_EMAIL). Non-admin: field tidak ada. Tidak masuk JWT.
   */
  async getMe(user: AuthUser): Promise<AuthUser> {
    if (!user.globalRole) return user;
    const scope = await getAdminScope(this.prisma, user.id);
    return { ...user, regionScope: scope.regionScope, isSuperAdmin: scope.isSuperAdmin };
  }

  /** Current user's own contact details (not part of the JWT-backed AuthUser). */
  async getMyContact(userId: string): Promise<{ phone: string | null; phonePublic: boolean }> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { phone: true, phonePublic: true }
    });
    return { phone: user.phone, phonePublic: user.phonePublic };
  }

  async updateProfile(
    userId: string,
    dto: { name?: string; avatarUrl?: string | null; phone?: string | null; phonePublic?: boolean }
  ): Promise<AuthUser & { phone: string | null; phonePublic: boolean }> {
    const data: { name?: string; avatarUrl?: string | null; phone?: string | null; phonePublic?: boolean } = {};

    if (dto.name !== undefined) {
      const trimmed = dto.name.trim();
      if (trimmed.length < 2) throw new BadRequestException('Nama minimal 2 karakter');
      if (trimmed.length > 120) throw new BadRequestException('Nama maksimal 120 karakter');
      data.name = trimmed;
    }

    if (dto.avatarUrl !== undefined) {
      // B05: hanya foto yang diunggah pengguna ini sendiri (POST /media/upload folder avatars menyimpan ke avatars/<userId>/). URL luar
      // dimuat di perangkat anggota lain dan bisa dipakai sebagai pelacak IP. null tetap mengembalikan ke avatar bawaan.
      if (dto.avatarUrl !== null && !isOwnMediaUrlWith(this.config, dto.avatarUrl, `avatars/${userId}`)) {
        throw new BadRequestException('Foto profil harus diunggah lewat aplikasi');
      }
      data.avatarUrl = dto.avatarUrl;
    }
    if (dto.phonePublic !== undefined) data.phonePublic = dto.phonePublic;

    if (dto.phone !== undefined) {
      // `phone` is unique — normalise a blank string to null so unset accounts don't collide.
      const phone = dto.phone?.trim() || null;
      if (phone) {
        const taken = await this.prisma.user.findFirst({ where: { phone, id: { not: userId } }, select: { id: true } });
        if (taken) throw new BadRequestException('Nomor telepon sudah digunakan akun lain');
      }
      data.phone = phone;
    }

    const avatarLama =
      data.avatarUrl !== undefined
        ? (await this.prisma.user.findUnique({ where: { id: userId }, select: { avatarUrl: true } }))?.avatarUrl
        : null;
    let user;
    try {
      user = await this.prisma.user.update({
        where: { id: userId },
        data,
        include: {
          globalRoles: true,
          memberships: { include: { komunitas: { select: { name: true, verificationStatus: true } } } }
        }
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        throw new BadRequestException('Nomor telepon sudah digunakan akun lain');
      }
      throw err;
    }
    // N9: folder avatars/<userId> hanya milik pengguna ini, jadi berkas lama aman dihapus.
    if (avatarLama && avatarLama !== data.avatarUrl) await this.media?.deleteOwnFile(avatarLama, [`avatars/${userId}`]);
    return { ...this.toAuthUser(user), phone: user.phone, phonePublic: user.phonePublic };
  }

  /** Keputusan tim No. 87: pengguna (termasuk admin) mengganti kata sandi sendiri dengan verifikasi kata sandi saat ini. */
  async changePassword(userId: string, dto: { currentPassword: string; newPassword: string }): Promise<{ changed: true }> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.status === 'DELETED') {
      throw new UnauthorizedException('Akun tidak ditemukan');
    }
    if (!verifyPassword(dto.currentPassword, user.passwordHash)) {
      throw coded(UnauthorizedException, 'Kata sandi saat ini salah', AUTH_ERROR_CODE.INVALID_CREDENTIALS);
    }
    if (dto.newPassword === dto.currentPassword) {
      throw new BadRequestException('Kata sandi baru harus berbeda dari kata sandi saat ini');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: userId },
        data: {
          passwordHash: hashPassword(dto.newPassword),
          mustChangePassword: false,
          tokenVersion: { increment: 1 }
        }
      });
      await tx.userSession.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() }
      });
      await tx.auditLog.create({
        data: {
          actorId: userId,
          action: 'USER_PASSWORD_CHANGED',
          entityType: 'User',
          entityId: userId,
          diff: {}
        }
      });
    });
    return { changed: true };
  }

  /**
   * "Hapus akun" — soft delete. The user row is kept (WasteTransaction, PointsLedgerEntry,
   * CommunityPost, AuditLog, … all FK to it and that history must stay intact), but its
   * status flips to DELETED, its PII is scrubbed, its unique email/phone are freed for
   * re-registration, and tokenVersion is bumped so any outstanding refresh token dies.
   */
  async deleteAccount(userId: string, dto: { password: string; reason?: string }): Promise<{ deleted: true }> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { globalRoles: true, memberships: true }
    });
    if (!user || user.status === 'DELETED') {
      throw new UnauthorizedException('Akun tidak ditemukan');
    }
    if (!verifyPassword(dto.password, user.passwordHash)) {
      throw coded(UnauthorizedException, 'Kata sandi salah', AUTH_ERROR_CODE.INVALID_CREDENTIALS);
    }

    // A komunitas must never be left without an active pengurus/petugas — mirrors the
    // guard in KomunitasService.updateMemberStatus / removeMember.
    for (const membership of user.memberships) {
      if (membership.status !== 'ACTIVE') continue;
      if (membership.role !== 'PENGURUS' && membership.role !== 'PETUGAS') continue;
      const others = await this.prisma.komunitasMembership.count({
        where: { komunitasId: membership.komunitasId, role: membership.role, status: 'ACTIVE', id: { not: membership.id } }
      });
      if (others === 0) {
        const label = membership.role === 'PENGURUS' ? 'pengurus komunitas' : 'petugas komunitas';
        throw new BadRequestException(
          `Anda ${label} terakhir yang aktif di salah satu komunitas. Tunjuk penggantinya lebih dulu sebelum menghapus akun.`
        );
      }
    }

    // Don't orphan the platform: the last SUPER_ADMIN can't self-delete.
    if (user.globalRoles.some((r) => r.role === 'SUPER_ADMIN')) {
      const otherSuperAdmins = await this.prisma.globalRoleAssignment.count({
        where: { role: 'SUPER_ADMIN', userId: { not: userId } }
      });
      if (otherSuperAdmins === 0) {
        throw new BadRequestException('Anda Super Admin terakhir. Tambahkan Super Admin lain sebelum menghapus akun.');
      }
    }

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      // Detach from every komunitas so rosters and membership-derived stats stop
      // counting them, but keep the membership rows (deposit history FK's to them).
      await tx.komunitasMembership.updateMany({ where: { userId, status: 'ACTIVE' }, data: { status: 'INACTIVE' } });
      // Drop still-pending join requests so they don't sit in a pengurus's queue forever.
      await tx.komunitasJoinRequest.deleteMany({ where: { userId, status: 'PENDING' } });
      // Strip any admin roles so the account cannot be restored with console access automatically.
      await tx.globalRoleAssignment.deleteMany({ where: { userId } });
      // Cabut seluruh sesi per perangkat yang masih aktif.
      await tx.userSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: now } });

      // Keputusan tim No. 53: tunda penghapusan PII selama 30 hari agar Super Admin masih bisa memulihkan akun.
      await tx.user.update({
        where: { id: userId },
        data: {
          status: 'DELETED',
          deletedAt: now,
          anonymizedAt: null,
          tokenVersion: { increment: 1 }
        }
      });

      await tx.auditLog.create({
        data: {
          actorId: userId,
          action: 'USER_SELF_DELETE',
          entityType: 'User',
          entityId: userId,
          diff: { reason: dto.reason ?? null }
        }
      });
    });

    return { deleted: true };
  }

  // A pengurus's account is gated on their komunitas's verification status.
  private async assertKomunitasApproved(komunitasId: string): Promise<void> {
    const komunitas = await this.prisma.komunitas.findUnique({
      where: { id: komunitasId },
      select: { verificationStatus: true, documents: true, name: true }
    });

    const status = komunitas?.verificationStatus;
    if (status !== 'APPROVED') {
      if (status === 'REJECTED') {
        // UX18: alasan penolakan (wajib diisi admin sejak C07, disimpan di documents.note) ikut ditampilkan; pemeriksaan ini
        // berjalan setelah kata sandi benar, jadi alasan tidak terbaca oleh orang yang hanya tahu email.
        const note = rejectionNoteOf(komunitas?.documents);
        throw coded(
          UnauthorizedException,
          note
            ? `Pendaftaran komunitas Anda ditolak. Alasan: ${note}. Hubungi admin untuk informasi lebih lanjut.`
            : 'Pendaftaran komunitas Anda ditolak. Hubungi admin untuk informasi lebih lanjut.',
          AUTH_ERROR_CODE.KOMUNITAS_REJECTED,
          { rejectionReason: note, komunitasId }
        );
      }
      // UX01: yang diverifikasi adalah komunitasnya, bukan akun.
      throw coded(
        UnauthorizedException,
        komunitas
          ? `Pendaftaran komunitas "${komunitas.name}" masih menunggu verifikasi admin. Anda bisa masuk setelah komunitas disetujui.`
          : 'Komunitas Anda masih menunggu verifikasi admin. Anda bisa masuk setelah komunitas disetujui.',
        AUTH_ERROR_CODE.KOMUNITAS_PENDING
      );
    }
  }

  /**
   * Hard "sign out everywhere": bumps tokenVersion so every outstanding access token
   * fails JwtStrategy's check and the refresh token stops minting new ones. Hanya untuk urusan
   * keamanan akun: suspend/nonaktif/hapus akun, reset atau ganti sandi, keluar, dan komunitas
   * yang tidak lagi APPROVED (C19, sejalan dengan gerbang login). Perubahan peran/keanggotaan
   * (naik, turun, dikeluarkan, peran admin dicabut) TIDAK memanggil ini: JwtStrategy membaca
   * ulang peran dari DB di setiap request, jadi akses berubah tanpa login ulang.
   */
  async invalidateSessions(userId: string): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: userId }, data: { tokenVersion: { increment: 1 } } }),
      this.prisma.userSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } })
    ]);
  }

  /**
   * C19: mencabut sesi semua pengguna yang punya keanggotaan AKTIF (peran apa pun) di komunitas itu, kecuali admin global. Dipakai saat
   * status verifikasi komunitas berubah menjadi bukan APPROVED.
   */
  async invalidateSessionsOfKomunitasMembers(komunitasId: string): Promise<void> {
    await this.prisma.user.updateMany({
      where: { memberships: { some: { komunitasId, status: 'ACTIVE' } }, globalRoles: { none: {} } },
      data: { tokenVersion: { increment: 1 } }
    });
  }

  /** Ekstrak `sid` dari header Authorization Bearer (untuk logout satu perangkat pada No. 30). */
  extractSessionIdFromBearer(authorization?: string): string | null {
    if (!authorization) return null;
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (!match) return null;
    try {
      const payload = this.jwt.verify<{ sid?: string }>(match[1], { secret: this.config.get<string>('JWT_ACCESS_SECRET') });
      return typeof payload.sid === 'string' ? payload.sid : null;
    } catch {
      return null;
    }
  }

  /**
   * Pengurus tahap 4: perangkat yang sedang masuk milik pengguna. Satu perangkat = satu keluarga sesi (familyId); `id` yang dikembalikan
   * adalah familyId (tetap sama walau token dirotasi tiap refresh), `current` = keluarga milik token pemanggil.
   */
  async listDeviceSessions(userId: string, currentSessionId: string | null) {
    const now = new Date();
    const live = await this.prisma.userSession.findMany({
      where: { userId, revokedAt: null, replacedById: null, expiresAt: { gt: now } },
      orderBy: { lastUsedAt: 'desc' }
    });
    if (live.length === 0) return [];
    const families = live.map((x) => x.familyId);
    const firsts = await this.prisma.userSession.groupBy({
      by: ['familyId'],
      where: { userId, familyId: { in: families } },
      _min: { createdAt: true }
    });
    const firstByFamily = new Map(firsts.map((f) => [f.familyId, f._min.createdAt]));
    const currentFamily = currentSessionId
      ? ((await this.prisma.userSession.findUnique({ where: { id: currentSessionId }, select: { familyId: true, userId: true } }))
          ?.familyId ?? null)
      : null;
    return live.map((x) => ({
      id: x.familyId,
      deviceLabel: deviceLabel(x.userAgent),
      ipKasar: x.ipHint ?? null,
      createdAt: (firstByFamily.get(x.familyId) ?? x.createdAt).toISOString(),
      lastUsedAt: x.lastUsedAt.toISOString(),
      current: currentFamily !== null && x.familyId === currentFamily
    }));
  }

  /** Keluarkan satu perangkat milik sendiri. Id milik orang lain atau yang tidak ada: 404. */
  async revokeDeviceSession(userId: string, familyId: string): Promise<{ revoked: true }> {
    const owned = await this.prisma.userSession.findFirst({
      where: { userId, familyId },
      orderBy: { lastUsedAt: 'desc' },
      select: { id: true, userAgent: true }
    });
    if (!owned) throw new NotFoundException('Perangkat tidak ditemukan');
    await this.prisma.$transaction(async (tx) => {
      await tx.userSession.updateMany({ where: { userId, familyId, revokedAt: null }, data: { revokedAt: new Date() } });
      await tx.auditLog.create({
        data: {
          actorId: userId,
          action: 'AUTH_DEVICE_SESSION_REVOKED',
          entityType: 'UserSession',
          entityId: owned.id,
          diff: { familyId, deviceLabel: deviceLabel(owned.userAgent) }
        }
      });
    });
    return { revoked: true };
  }

  /** Keluarkan semua perangkat lain; perangkat pemanggil tetap masuk. */
  async revokeOtherDeviceSessions(userId: string, currentSessionId: string | null): Promise<{ revokedCount: number }> {
    const current = currentSessionId
      ? await this.prisma.userSession.findUnique({ where: { id: currentSessionId }, select: { familyId: true, userId: true } })
      : null;
    const keepFamily = current && current.userId === userId ? current.familyId : null;
    const rows = await this.prisma.userSession.findMany({
      where: { userId, revokedAt: null, replacedById: null, ...(keepFamily ? { familyId: { not: keepFamily } } : {}) },
      select: { familyId: true }
    });
    const families = [...new Set(rows.map((r) => r.familyId))];
    if (families.length > 0) {
      await this.prisma.$transaction(async (tx) => {
        await tx.userSession.updateMany({
          where: { userId, familyId: { in: families }, revokedAt: null },
          data: { revokedAt: new Date() }
        });
        await tx.auditLog.create({
          data: {
            actorId: userId,
            action: 'AUTH_OTHER_SESSIONS_REVOKED',
            entityType: 'User',
            entityId: userId,
            diff: { revokedCount: families.length }
          }
        });
      });
    }
    return { revokedCount: families.length };
  }

  /**
   * Keputusan tim No. 30 (memperbarui A13):
   * - `scope: 'device'` dengan `sessionId`: hanya mencabut keluarga sesi perangkat ini; perangkat lain tetap masuk.
   * - `scope: 'all'` (bawaan bila tanpa opsi, menjaga kompatibilitas A13): mencabut semua sesi di semua perangkat.
   */
  async logout(userId: string, options?: { scope?: 'device' | 'all'; sessionId?: string | null }): Promise<void> {
    if (options?.scope === 'device' && options.sessionId) {
      const session = await this.prisma.userSession.findUnique({
        where: { id: options.sessionId },
        select: { userId: true, familyId: true }
      });
      if (session && session.userId === userId) {
        await this.prisma.userSession.updateMany({
          where: { userId, familyId: session.familyId, revokedAt: null },
          data: { revokedAt: new Date() }
        });
        return;
      }
    }
    await this.invalidateSessions(userId);
  }

  /**
   * Defence in depth for sensitive admin actions: re-checks against the DB that the
   * actor still holds a global admin role, on top of RolesGuard (which already enforces
   * the specific role per request with fresh data). Cheap, and only on the rare admin
   * write paths that call it.
   */
  async assertStillGlobalAdmin(userId: string): Promise<void> {
    const held = await this.prisma.globalRoleAssignment.findFirst({ where: { userId } });
    if (!held) throw new ForbiddenException('Peran admin Anda sudah dicabut');
  }

  private async issueTokens(
    user: AuthUser,
    tokenVersion: number,
    rotation?: { familyId: string; replaceSessionId: string },
    device?: DeviceContext & { ipHint?: string | null }
  ): Promise<TokenPair> {
    const familyId = rotation?.familyId ?? randomUUID();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const session = await this.prisma.$transaction(async (tx) => {
      const created = await tx.userSession.create({
        data: {
          userId: user.id,
          familyId,
          expiresAt,
          userAgent: device?.userAgent ? device.userAgent.slice(0, 300) : null,
          // Hanya bentuk samar yang disimpan (privasi).
          ipHint: device?.ipHint ?? maskIp(device?.ip)
        }
      });
      if (rotation?.replaceSessionId) {
        const now = new Date();
        const claimed = await tx.userSession.updateMany({
          where: {
            id: rotation.replaceSessionId,
            userId: user.id,
            replacedById: null,
            revokedAt: null,
            expiresAt: { gt: now }
          },
          data: { replacedById: created.id, lastUsedAt: now }
        });
        if (claimed.count === 0) {
          // Pemakaian ulang token paralel (RFC 6819): batalkan sesi baru dan cabut seluruh keluarga sesi.
          await tx.userSession.delete({ where: { id: created.id } });
          await tx.userSession.updateMany({
            where: { userId: user.id, familyId, revokedAt: null },
            data: { revokedAt: now }
          });
          return null;
        }
      }
      return created;
    });

    if (!session) {
      throw new UnauthorizedException('Refresh token tidak valid');
    }

    const accessToken = this.jwt.sign(
      { sub: user.id, tokenVersion, sid: session.id, user },
      { secret: this.config.get<string>('JWT_ACCESS_SECRET'), expiresIn: this.config.get<string>('JWT_ACCESS_TTL') }
    );
    const refreshToken = this.jwt.sign(
      { sub: user.id, tokenVersion, sid: session.id, familyId },
      { secret: this.config.get<string>('JWT_REFRESH_SECRET'), expiresIn: this.config.get<string>('JWT_REFRESH_TTL') }
    );
    return { accessToken, refreshToken, user };
  }

  // Kept as a thin instance method so existing call sites read unchanged; the mapping
  // itself lives in auth-user.mapper.ts so JwtStrategy can reuse it per request.
  private toAuthUser(user: UserWithRoles): AuthUser {
    return toAuthUser(user);
  }
}
