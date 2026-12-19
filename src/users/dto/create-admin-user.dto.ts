import { IsEmail, IsString, MaxLength } from 'class-validator';
import { NormalizeEmail } from '../../common/email';
import { TanpaTandaKurung } from '../../common/validation';
import { SandiBaru } from '../../common/sandi';

export class CreateAdminUserDto {
  @IsString()
  @MaxLength(120)
  @TanpaTandaKurung()
  name!: string;

  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @SandiBaru()
  password!: string;
}
