import { Transform } from 'class-transformer';
import { IsOptional, IsString, MaxLength } from 'class-validator';

export class DeleteWasteTransactionDto {
  /** Alasan hapus (opsional di BE; kewajiban mengisinya adalah aturan UI). Dipangkas; maksimal 300 karakter. */
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MaxLength(300, { message: 'Alasan hapus maksimal 300 karakter' })
  reason?: string;
}
