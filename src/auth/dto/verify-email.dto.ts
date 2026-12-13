import { IsEmail, IsString, Length } from 'class-validator';
import { NormalizeEmail } from '../../common/email';

export class VerifyEmailDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @IsString()
  @Length(6, 6)
  otp!: string;
}
