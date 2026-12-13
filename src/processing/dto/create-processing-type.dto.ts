import { IsString, MaxLength, MinLength } from 'class-validator';
import { Trim } from '../../common/validation';

export class CreateProcessingTypeDto {
  @Trim()
  @IsString({ message: 'Nama jenis wajib diisi' })
  @MinLength(1, { message: 'Nama jenis wajib diisi' })
  @MaxLength(80, { message: 'Nama jenis maksimal 80 karakter' })
  name!: string;
}
