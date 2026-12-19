import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport, Transporter } from 'nodemailer';
import { Resend } from 'resend';
import { LOGO_CID, MailContent, passwordChangedEmail, passwordResetEmail, verificationEmail } from './mail.templates';

const LOGO_FILENAME = 'logo-rumah-pilah-name.png';

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transporter: Transporter | null;
  private readonly resend: Resend | null;
  private readonly from: string;
  /** Read once at startup so every send doesn't hit the disk. */
  private readonly logo: Buffer | null;

  constructor(config: ConfigService) {
    const isProduction = config.get<string>('NODE_ENV') === 'production';
    const smtpHost = config.get<string>('SMTP_HOST')?.trim();
    const smtpUser = config.get<string>('SMTP_USER')?.trim();
    const smtpPassword = config.get<string>('SMTP_PASSWORD')?.trim();
    const hasAuth = Boolean(smtpUser && smtpPassword);
    const hasPartialAuth = Boolean(smtpUser) !== Boolean(smtpPassword);

    if (smtpHost) {
      if (hasPartialAuth) {
        this.logger.error('Konfigurasi SMTP tidak lengkap: SMTP_USER dan SMTP_PASSWORD harus diisi keduanya atau dikosongkan keduanya.');
        this.transporter = null;
      } else if (!hasAuth && isProduction) {
        this.logger.error('SMTP tanpa autentikasi ditolak di production: isi SMTP_USER dan SMTP_PASSWORD.');
        this.transporter = null;
      } else {
        const rawPort = config.get<number | string>('SMTP_PORT');
        const smtpPort = Number(rawPort) || 465;
        const smtpSecureRaw = config.get<string>('SMTP_SECURE')?.trim();
        const secure = smtpSecureRaw === 'true' ? true : smtpSecureRaw === 'false' ? false : smtpPort === 465;
        this.transporter = createTransport({
          host: smtpHost,
          port: smtpPort,
          secure,
          ...(hasAuth ? { auth: { user: smtpUser, pass: smtpPassword } } : {})
        });
      }
    } else {
      this.transporter = null;
    }

    const apiKey = config.get<string>('RESEND_API_KEY')?.trim();
    this.resend = !this.transporter && apiKey ? new Resend(apiKey) : null;
    this.from = config.get<string>('MAIL_FROM') ?? 'Rumah Pilah <onboarding@resend.dev>';
    this.logo = this.loadLogo();
    if (!this.isConfigured && isProduction) {
      // Production tanpa SMTP/Resend: OTP tetap acak (lihat AuthService.buatOtp) tetapi tidak terkirim, jadi daftar dan lupa sandi tidak bisa dipakai.
      this.logger.error('Email belum dikonfigurasi di production: isi SMTP_* atau RESEND_API_KEY dan MAIL_FROM agar OTP terkirim.');
    }
  }

  get isConfigured(): boolean {
    return this.transporter !== null || this.resend !== null;
  }

  async sendOtpEmail(to: string, otp: string, ttlMinutes = 10): Promise<void> {
    await this.send(to, passwordResetEmail(otp, ttlMinutes));
  }

  async sendVerificationEmail(to: string, otp: string, ttlMinutes = 10): Promise<void> {
    await this.send(to, verificationEmail(otp, ttlMinutes));
  }

  async sendPasswordChangedEmail(to: string): Promise<void> {
    await this.send(to, passwordChangedEmail());
  }

  /**
   * The logo ships next to the compiled sources (see `assets` in nest-cli.json).
   * A missing file only costs us the header image, so degrade instead of throwing.
   */
  private loadLogo(): Buffer | null {
    const path = join(__dirname, 'assets', LOGO_FILENAME);
    if (!existsSync(path)) {
      this.logger.warn(`Logo email tidak ditemukan di ${path} — email dikirim tanpa logo.`);
      return null;
    }
    return readFileSync(path);
  }

  private async send(to: string, content: MailContent): Promise<void> {
    const { subject, html, text } = content;

    if (this.transporter) {
      await this.transporter.sendMail({
        from: this.from,
        to,
        subject,
        text,
        html,
        attachments: this.logo ? [{ filename: LOGO_FILENAME, content: this.logo, cid: LOGO_CID, contentType: 'image/png' }] : []
      });
      return;
    }

    if (this.resend) {
      const { error } = await this.resend.emails.send({
        from: this.from,
        to,
        subject,
        text,
        html,
        attachments: this.logo
          ? [{ filename: LOGO_FILENAME, content: this.logo, contentId: LOGO_CID, contentType: 'image/png' }]
          : undefined
      });
      if (error) {
        throw new Error(`Gagal mengirim email: ${error.message}`);
      }
      return;
    }

    this.logger.warn(`Mail belum dikonfigurasi — melewati email ke ${to}: "${subject}"`);
  }
}
