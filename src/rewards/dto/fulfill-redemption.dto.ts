import { IsOptional, IsString, MaxLength } from 'class-validator';
import { Trim } from '../../common/validation';

export class FulfillRedemptionDto {
  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(500, { message: 'Kode atau keterangan pengiriman maksimal 500 karakter' })
  deliveryNote?: string;
}
