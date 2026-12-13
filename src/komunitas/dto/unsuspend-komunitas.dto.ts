import { IsOptional, IsString, MaxLength } from 'class-validator';

export class UnsuspendKomunitasDto {
  /** Admin A2: alasan wajib 5..300 (dicek di service) saat mencabut suspend. */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
