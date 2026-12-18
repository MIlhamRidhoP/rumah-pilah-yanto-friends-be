import { IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { NormalizeEmail } from '../../common/email';
import { IsPhoneId, Trim } from '../../common/validation';

export class RegisterDto {
  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Nama wajib diisi' })
  @MaxLength(120)
  name!: string;

  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  @IsPhoneId()
  phone?: string;

  @IsString()
  @MinLength(6, { message: 'Kata sandi minimal 6 karakter' })
  @MaxLength(72, { message: 'Kata sandi maksimal 72 karakter' })
  password!: string;
}
