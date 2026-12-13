import { IsEmail } from 'class-validator';
import { NormalizeEmail } from '../../common/email';

export class ForgotPasswordDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;
}
