import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';
import { NormalizeEmail } from '../../common/email';

export class CreateAdminUserDto {
  @IsString()
  @MaxLength(120)
  name!: string;

  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @IsString()
  @MinLength(6, { message: 'Kata sandi minimal 6 karakter' })
  @MaxLength(72, { message: 'Kata sandi maksimal 72 karakter' })
  password!: string;
}
