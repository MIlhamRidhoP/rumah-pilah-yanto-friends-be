import { IsBoolean, IsOptional, IsString, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { IsPhoneId, OptionalNotNull, Trim, TanpaTandaKurung } from '../../common/validation';

export class UpdateProfileDto {
  // Keputusan tim No. 87: pengguna (termasuk admin di Pengaturan) bisa mengubah nama tampilannya sendiri.
  @OptionalNotNull()
  @Trim()
  @IsString()
  @MinLength(2, { message: 'Nama minimal 2 karakter' })
  @MaxLength(120, { message: 'Nama maksimal 120 karakter' })
  @TanpaTandaKurung()
  name?: string;

  // A string URL sets the avatar; an explicit null clears it back to the default.
  @IsOptional()
  @ValidateIf((_o, value) => value !== null)
  @IsString()
  avatarUrl?: string | null;

  // A string sets the phone; an explicit null (or blank) clears it.
  @IsOptional()
  @ValidateIf((_o, value) => value !== null)
  @IsString()
  @MaxLength(30)
  @IsPhoneId()
  phone?: string | null;

  // Opt-in to expose the phone as the user's komunitas narahubung number.
  @OptionalNotNull()
  @IsBoolean()
  phonePublic?: boolean;
}
