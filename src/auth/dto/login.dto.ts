import { IsEmail, IsString, MinLength } from 'class-validator';
import { NormalizeEmail } from '../../common/email';

export class LoginDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @IsString()
  @MinLength(3)
  password!: string;
}
