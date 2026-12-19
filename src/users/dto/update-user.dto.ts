import { IsEmail, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { NormalizeEmail } from '../../common/email';
import { IsPhoneId, TanpaTandaKurung } from '../../common/validation';

export class UpdateUserDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  @TanpaTandaKurung()
  name?: string;

  @IsOptional()
  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  @MaxLength(254)
  email?: string;

  // A string sets the phone; an explicit null (or blank) clears it. `phone` is unique,
  // so the service normalises a blank string to null before writing.
  @IsOptional()
  @ValidateIf((_o, value) => value !== null)
  @IsString()
  @MaxLength(30)
  @IsPhoneId()
  phone?: string | null;
}
