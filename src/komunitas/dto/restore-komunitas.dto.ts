import { IsOptional, IsString, MaxLength } from 'class-validator';

export class RestoreKomunitasDto {
  /** Opsional; bila diisi harus 5..300 karakter (dicek di service). */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
