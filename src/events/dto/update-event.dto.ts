import { IsDateString, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { INT4_MAX, Trim, TanpaTandaKurung } from '../../common/validation';

export class UpdateEventDto {
  @IsOptional()
  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Judul event wajib diisi' })
  @MaxLength(200, { message: 'Judul event maksimal 200 karakter' })
  @TanpaTandaKurung()
  title?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  location?: string;

  @IsOptional()
  @IsDateString()
  startsAt?: string;

  @IsOptional()
  @IsDateString()
  endsAt?: string | null;

  @IsOptional()
  @IsInt({ message: 'Poin reward harus berupa bilangan bulat' })
  @Min(0, { message: 'Poin reward tidak boleh kurang dari 0' })
  @Max(INT4_MAX, { message: 'Poin reward terlalu besar' })
  pointsReward?: number;

  @IsOptional()
  @IsInt({ message: 'Kapasitas harus berupa bilangan bulat' })
  @Min(1, { message: 'Kapasitas minimal 1' })
  @Max(INT4_MAX, { message: 'Kapasitas terlalu besar' })
  capacity?: number;

  /** "Yang perlu dibawa": satu butir per baris; string kosong/null menghapus. */
  @IsOptional()
  @IsString()
  @MaxLength(1000, { message: 'Daftar bawaan maksimal 1000 karakter' })
  bringItems?: string | null;

  /** Admin A4-D1: alasan wajib 5..300 bila Admin mengubah event komunitas buatan Pengurus (dicek di service). */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
