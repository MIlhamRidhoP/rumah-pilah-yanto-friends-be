import { IsEmail, IsString, Length, Matches } from 'class-validator';
import { NormalizeEmail } from '../../common/email';

export class VerifyEmailDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @IsString()
  @Length(6, 6, { message: 'Kode harus terdiri dari 6 angka' })
  @Matches(/^\d{6}$/, { message: 'Kode harus terdiri dari 6 angka' })
  otp!: string;
}
