import { IsArray, IsEmail, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { WasteFacility } from '@green-community/database';
import { ACTIVE_WASTE_FACILITIES } from '@green-community/types';
import { NormalizeEmail } from '../../common/email';
import { IsPhoneId, Trim, TanpaTandaKurung } from '../../common/validation';
import { SandiBaru } from '../../common/sandi';

// photoUrl is intentionally not part of this DTO: the community photo is uploaded in a
// separate step (POST /komunitas/register/:komunitasId/upload-photo) after this endpoint
// creates the Komunitas and returns its id, since the FTP-backed folder layout groups the
// photo under community/{komunitasId}/.

export class RegisterKomunitasDto {
  // D21: dipangkas, wajib isi, dan dibatasi panjangnya (sejalan UpdateKomunitasDto).
  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Nama komunitas wajib diisi' })
  @MaxLength(120, { message: 'Nama komunitas maksimal 120 karakter' })
  @TanpaTandaKurung()
  komunitasName!: string;

  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Kecamatan wajib diisi' })
  @MaxLength(100, { message: 'Kecamatan maksimal 100 karakter' })
  kecamatan!: string;

  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Kelurahan wajib diisi' })
  @MaxLength(100, { message: 'Kelurahan maksimal 100 karakter' })
  kelurahan!: string;

  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Alamat wajib diisi' })
  @MaxLength(300, { message: 'Alamat maksimal 300 karakter' })
  address!: string;

  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Nama narahubung wajib diisi' })
  @MaxLength(100, { message: 'Nama narahubung maksimal 100 karakter' })
  @TanpaTandaKurung()
  contactName!: string;

  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Nomor kontak wajib diisi' })
  @IsPhoneId({ message: 'Nomor kontak tidak valid. Gunakan nomor Indonesia, mis. 081234567890' })
  contactPhone!: string;

  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @SandiBaru()
  password!: string;

  // ACTIVE_WASTE_FACILITIES excludes retired types (CAMPUR, LAIN_LAIN, BIJIH_PLASTIK) — a
  // komunitas's facilities list must never gain one of those back. See RETIRED_WASTE_FACILITIES.
  @IsArray()
  @IsIn(ACTIVE_WASTE_FACILITIES, { each: true })
  facilities!: WasteFacility[];

  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(500, { message: 'Deskripsi maksimal 500 karakter' })
  description?: string;
}
