import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { Trim } from '../../common/validation';

export class CancelEventDto {
  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Alasan pembatalan wajib diisi' })
  @MaxLength(300, { message: 'Alasan pembatalan maksimal 300 karakter' })
  reason!: string;
}
