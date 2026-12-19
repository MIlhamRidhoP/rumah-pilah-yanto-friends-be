import { IsDateString, IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { INT4_MAX, Trim, TanpaTandaKurung } from '../../common/validation';

export class CreateEventDto {
  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Judul event wajib diisi' })
  @MaxLength(200, { message: 'Judul event maksimal 200 karakter' })
  @TanpaTandaKurung()
  title!: string;

  @IsString()
  description!: string;

  @IsOptional()
  @IsString()
  location?: string;

  @IsDateString()
  startsAt!: string;

  @IsOptional()
  @IsDateString()
  endsAt?: string;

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

  /** "Yang perlu dibawa": satu butir per baris. */
  @IsOptional()
  @IsString()
  @MaxLength(1000, { message: 'Daftar bawaan maksimal 1000 karakter' })
  bringItems?: string;

  /** Lingkup: kosong = event GLOBAL (hanya Admin); terisi = event komunitas itu (Pengurus komunitas itu, atau Admin sewilayah). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  komunitasId?: string;
}
