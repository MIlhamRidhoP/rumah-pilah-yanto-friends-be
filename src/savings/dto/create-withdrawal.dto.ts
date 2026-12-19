import { IsNumber, IsOptional, IsPositive, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { DECIMAL_12_2_MAX } from '../../common/validation';

export class CreateWithdrawalDto {
  /** Rupiah, positif, maksimal 2 desimal. */
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
  @Min(0.01, { message: 'Nominal minimal Rp 0,01' })
  @Max(DECIMAL_12_2_MAX, { message: 'Nominal melebihi batas wajar' })
  @IsPositive()
  amount!: number;

  /** Kunci idempoten dari klien (UUID); pengiriman ulang dengan requestId sama tidak menggandakan penarikan. */
  @IsUUID()
  requestId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}
