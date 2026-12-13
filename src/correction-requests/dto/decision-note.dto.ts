import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

/** Admin A3-D9: persetujuan oleh admin global wajib beralasan (5..300); Pengurus tidak perlu. */
export class ApproveCorrectionRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}

export class RejectCorrectionRequestDto {
  @IsString({ message: 'Alasan penolakan wajib diisi' })
  @MinLength(1, { message: 'Alasan penolakan wajib diisi' })
  @MaxLength(300, { message: 'Alasan penolakan maksimal 300 karakter' })
  note!: string;
}
