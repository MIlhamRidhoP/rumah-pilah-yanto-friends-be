import { IsEmail, IsIn, IsNotEmpty, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { NormalizeEmail } from '../../common/email';
import { IsPhoneId, Trim } from '../../common/validation';

export class AddMemberDto {
  @NormalizeEmail()
  @IsEmail({}, { message: 'Format email tidak valid' })
  email!: string;

  @Trim()
  @IsString({ message: 'Nama wajib diisi' })
  @IsNotEmpty({ message: 'Nama wajib diisi' })
  @MaxLength(120, { message: 'Nama maksimal 120 karakter' })
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  @IsPhoneId()
  phone?: string;

  // Set by an admin from the "Tambah Pengguna" form. When omitted (e.g. a pengurus adding a
  // member from the app), a temp password is generated and returned instead. Ignored when
  // the email already belongs to an existing account.
  @IsOptional()
  @IsString()
  @MinLength(6, { message: 'Kata sandi minimal 6 karakter' })
  @MaxLength(72)
  password?: string;

  @IsIn(['PENGURUS', 'PETUGAS', 'ANGGOTA'])
  role!: 'PENGURUS' | 'PETUGAS' | 'ANGGOTA';

  @IsOptional()
  @IsString()
  @MaxLength(20, { message: 'RT/RW maksimal 20 karakter' })
  rtRw?: string;
}
