import { IsBoolean, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Trim } from '../../common/validation';

export class UpdateProcessingTypeDto {
  @IsOptional()
  @Trim()
  @IsString({ message: 'Nama jenis wajib diisi' })
  @MinLength(1, { message: 'Nama jenis wajib diisi' })
  @MaxLength(80, { message: 'Nama jenis maksimal 80 karakter' })
  name?: string;

  @IsOptional()
  @IsBoolean({ message: 'Status aktif harus benar atau salah' })
  active?: boolean;
}
