import { plainToInstance, Transform, Type } from 'class-transformer';
import { IsIn, IsInt, IsNumber, IsOptional, IsString, Max, Min, ValidateIf, validateSync } from 'class-validator';

class EnvironmentVariables {
  @IsIn(['development', 'production', 'test'])
  NODE_ENV = 'development';

  @IsString()
  DATABASE_URL!: string;

  @IsString()
  JWT_ACCESS_SECRET!: string;

  @IsString()
  JWT_REFRESH_SECRET!: string;

  @IsOptional()
  @IsString()
  JWT_ACCESS_TTL = '15m';

  // Key for encrypting stored TOTP secrets at rest — 64 hex chars or base64 for 32 bytes.
  // Optional in dev (a key is derived from JWT_ACCESS_SECRET); set explicitly in production.
  @IsOptional()
  @IsString()
  MFA_SECRET_ENCRYPTION_KEY?: string;

  // 'true' = OTP tetap 123456 saat email belum dikonfigurasi. Hanya lokal/uji; diabaikan bila NODE_ENV=production.
  @IsOptional()
  @IsString()
  ALLOW_STATIC_OTP?: string;

  // Masa berlaku OTP verifikasi email & reset kata sandi dalam menit (bawaan 10).
  @IsOptional()
  @Transform(({ obj }: { obj: Record<string, unknown> }) => {
    const raw = obj.OTP_TTL_MINUTES;
    return raw === '' || raw === undefined || raw === null ? 10 : Number(raw);
  })
  @IsInt()
  @Min(1)
  @Max(60)
  OTP_TTL_MINUTES = 10;

  @IsOptional()
  @IsString()
  JWT_REFRESH_TTL = '7d';

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  API_PORT = 3333;

  @IsOptional()
  @IsString()
  REDIS_URL?: string;

  @IsOptional()
  @IsString()
  S3_ENDPOINT?: string;

  @IsOptional()
  @IsString()
  S3_BUCKET?: string;

  @IsOptional()
  @IsIn(['local', 'ftp'])
  STORAGE_DRIVER: 'local' | 'ftp' = 'local';

  @ValidateIf((o: EnvironmentVariables) => o.STORAGE_DRIVER === 'ftp')
  @IsString()
  FTP_HOST?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  FTP_PORT = 21;

  @ValidateIf((o: EnvironmentVariables) => o.STORAGE_DRIVER === 'ftp')
  @IsString()
  FTP_USER?: string;

  @ValidateIf((o: EnvironmentVariables) => o.STORAGE_DRIVER === 'ftp')
  @IsString()
  FTP_PASSWORD?: string;

  @ValidateIf((o: EnvironmentVariables) => o.STORAGE_DRIVER === 'ftp')
  @IsString()
  STATICS_PUBLIC_URL?: string;

  @IsOptional()
  @IsString()
  CORS_ORIGIN?: string;

  @IsOptional()
  @IsString()
  RESEND_API_KEY?: string;

  @IsOptional()
  @IsString()
  SMTP_HOST?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  SMTP_PORT = 465;

  @IsOptional()
  @Transform(({ value }: { value: unknown }) => (value === '' ? undefined : value))
  @IsIn(['true', 'false'])
  SMTP_SECURE?: 'true' | 'false';

  @IsOptional()
  @IsString()
  SMTP_USER?: string;

  @IsOptional()
  @IsString()
  SMTP_PASSWORD?: string;

  @IsOptional()
  @IsString()
  MAIL_FROM = 'Rumah Pilah <onboarding@resend.dev>';

  @IsOptional()
  @IsString()
  DLH_API_BASE_URL?: string;

  @IsOptional()
  @IsString()
  DLH_SYNC_MOCK = 'true';
}

export function validateEnv(config: Record<string, unknown>): EnvironmentVariables {
  const validated = plainToInstance(EnvironmentVariables, config, { enableImplicitConversion: true });
  const errors = validateSync(validated, { skipMissingProperties: false });
  if (errors.length > 0) {
    throw new Error(`Config validation error: ${errors.map((e) => Object.values(e.constraints ?? {}).join(', ')).join('; ')}`);
  }
  return validated;
}
