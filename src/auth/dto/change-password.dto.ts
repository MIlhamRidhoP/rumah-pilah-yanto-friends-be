import { IsString, MaxLength, MinLength } from 'class-validator';

/** Keputusan tim No. 87: ganti kata sandi sendiri dari akun yang sedang masuk (ASVS 2.1.5). */
export class ChangePasswordDto {
  @IsString()
  @MinLength(1, { message: 'Kata sandi saat ini wajib diisi' })
  @MaxLength(72)
  currentPassword!: string;

  @IsString()
  @MinLength(6, { message: 'Kata sandi baru minimal 6 karakter' })
  @MaxLength(72, { message: 'Kata sandi baru maksimal 72 karakter' })
  newPassword!: string;
}
