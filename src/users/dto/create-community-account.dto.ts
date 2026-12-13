import { IsEmail, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { NormalizeEmail } from '../../common/email';
import { IsPhoneId, Trim } from '../../common/validation';

/** Admin A2-D5: Admin membuat akun komunitas (Anggota/Petugas/Pengurus) dengan sandi awal; akun wajib ganti sandi saat masuk pertama. */
export class CreateCommunityAccountDto {
  @Trim()
  @IsString({ message: 'Nama wajib diisi' })
  @IsNotEmpty({ message: 'Nama wajib diisi' })
  @MaxLength(120, { message: 'Nama maksimal 120 karakter' })
  name!: string;

  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  @IsPhoneId()
  phone?: string;

  @IsString({ message: 'Komunitas wajib dipilih' })
  @IsNotEmpty({ message: 'Komunitas wajib dipilih' })
  komunitasId!: string;

  @IsIn(['ANGGOTA', 'PETUGAS', 'PENGURUS'], { message: 'Peran harus ANGGOTA, PETUGAS, atau PENGURUS' })
  role!: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';

  @IsString({ message: 'Sandi awal wajib diisi' })
  @MinLength(6, { message: 'Kata sandi minimal 6 karakter' })
  @MaxLength(72, { message: 'Kata sandi maksimal 72 karakter' })
  initialPassword!: string;
}
