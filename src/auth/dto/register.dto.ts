import { IsEmail, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { NormalizeEmail } from '../../common/email';
import { IsPhoneId, Trim, TanpaTandaKurung } from '../../common/validation';
import { SandiBaru } from '../../common/sandi';

export class RegisterDto {
  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Nama wajib diisi' })
  @MaxLength(120)
  @TanpaTandaKurung()
  name!: string;

  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  @IsPhoneId()
  phone?: string;

  @SandiBaru()
  password!: string;
}
