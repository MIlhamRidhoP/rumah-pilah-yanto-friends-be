import { IsOptional, IsString, MaxLength } from 'class-validator';
import { Trim } from '../../common/validation';

export class CancelRedemptionDto {
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(300, { message: 'Alasan pembatalan maksimal 300 karakter' })
  reason?: string;
}
