import { IsString, MaxLength, MinLength } from 'class-validator';
import { SandiBaru } from '../../common/sandi';

/** Keputusan tim No. 87: ganti kata sandi sendiri dari akun yang sedang masuk (ASVS 2.1.5). */
export class ChangePasswordDto {
  @IsString()
  @MinLength(1, { message: 'Kata sandi saat ini wajib diisi' })
  @MaxLength(72)
  currentPassword!: string;

  @SandiBaru()
  newPassword!: string;
}
