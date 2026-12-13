import { IsString, ValidateIf } from 'class-validator';

export class SetCountedByDto {
  /** Keanggotaan Petugas/Pengurus aktif yang menghitung sesi. null = kembali ke bawaan (pencatat sesi). */
  @ValidateIf((_o, value) => value !== null)
  @IsString({ message: 'membershipId harus teks atau null' })
  membershipId!: string | null;
}
