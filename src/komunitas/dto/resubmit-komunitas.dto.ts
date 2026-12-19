import { ArrayMinSize, IsArray, IsEmail, IsEnum, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { WasteFacility } from '@green-community/types';
import { IsPhoneId, Trim, TanpaTandaKurung } from '../../common/validation';

/** Keputusan tim No. 62 & 77: memuat data komunitas REJECTED dengan akun pengurus yang sama. */
export class ResubmitKomunitasPreviewDto {
  @Trim()
  @IsEmail({}, { message: 'Format email tidak valid' })
  @MaxLength(254)
  email!: string;

  @IsString()
  @MinLength(1, { message: 'Kata sandi wajib diisi' })
  @MaxLength(72)
  password!: string;
}

/** Keputusan tim No. 62 & 77: memperbaiki data dan mengajukan ulang komunitas berstatus REJECTED. */
export class ResubmitKomunitasDto extends ResubmitKomunitasPreviewDto {
  @Trim()
  @IsString()
  @MinLength(2, { message: 'Nama komunitas minimal 2 karakter' })
  @MaxLength(150)
  @TanpaTandaKurung()
  komunitasName!: string;

  @Trim()
  @IsString()
  @MinLength(1, { message: 'Kecamatan wajib diisi' })
  @MaxLength(100)
  kecamatan!: string;

  @Trim()
  @IsString()
  @MinLength(1, { message: 'Kelurahan wajib diisi' })
  @MaxLength(100)
  kelurahan!: string;

  @Trim()
  @IsString()
  @MinLength(1, { message: 'Alamat wajib diisi' })
  @MaxLength(300)
  address!: string;

  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(500)
  description?: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'Pilih minimal 1 fasilitas' })
  @IsEnum(WasteFacility, { each: true })
  facilities!: WasteFacility[];

  @Trim()
  @IsString()
  @MinLength(2, { message: 'Nama penanggung jawab minimal 2 karakter' })
  @MaxLength(120)
  @TanpaTandaKurung()
  contactName!: string;

  @Trim()
  @IsString()
  @MaxLength(30)
  @IsPhoneId()
  contactPhone!: string;
}
