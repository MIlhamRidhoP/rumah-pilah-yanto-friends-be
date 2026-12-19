import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';
import { NormalizeEmail } from '../../common/email';

export class LoginDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @IsString()
  @MinLength(3)
  @MaxLength(128, { message: 'Kata sandi terlalu panjang' })
  password!: string;
}
