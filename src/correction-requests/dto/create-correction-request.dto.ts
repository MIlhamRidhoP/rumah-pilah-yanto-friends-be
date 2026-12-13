import { Type } from 'class-transformer';
import { IsDefined, IsNotEmptyObject, IsString, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { UpdateSelfReportDto } from '../../waste-transactions/dto/update-self-report.dto';

export class CreateCorrectionRequestDto {
  /** Isi koreksi yang diusulkan: body yang sama dengan PATCH /waste-transactions/:id/correct. */
  @IsDefined({ message: 'Isi koreksi wajib diisi' })
  @IsNotEmptyObject({}, { message: 'Isi koreksi wajib diisi' })
  @ValidateNested()
  @Type(() => UpdateSelfReportDto)
  payload!: UpdateSelfReportDto;

  @IsString({ message: 'Alasan koreksi wajib diisi' })
  @MinLength(1, { message: 'Alasan koreksi wajib diisi' })
  @MaxLength(300, { message: 'Alasan koreksi maksimal 300 karakter' })
  reason!: string;
}
