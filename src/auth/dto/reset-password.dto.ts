import { IsString, MaxLength, MinLength } from 'class-validator';

export class ResetPasswordDto {
  @IsString()
  resetToken!: string;

  @IsString()
  @MinLength(6, { message: 'Kata sandi baru minimal 6 karakter' })
  @MaxLength(72, { message: 'Kata sandi baru maksimal 72 karakter' })
  newPassword!: string;
}
