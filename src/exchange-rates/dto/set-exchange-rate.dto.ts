import { IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class SetExchangeRateDto {
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Kurs harus berupa angka (maks. 2 desimal)' })
  @Min(0, { message: 'Kurs tidak boleh negatif' })
  @Max(1000000, { message: 'Kurs melebihi batas wajar' })
  rupiahPerPoint!: number;

  /** Share of a deposit's value paid as points. Omitted = keep the komunitas' current share (10 if never set). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Persentase poin harus berupa angka (maks. 2 desimal)' })
  @Min(1, { message: 'Persentase poin minimal 1' })
  @Max(100, { message: 'Persentase poin maksimal 100' })
  pointRatePercent?: number;

  /** Admin A2: alasan wajib 5..300 (dicek di service) bila pelakunya Admin global; diabaikan untuk Pengurus. */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
