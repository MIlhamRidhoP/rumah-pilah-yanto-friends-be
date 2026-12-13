import { IsNumber, IsOptional, IsPositive, IsString, IsUUID, MaxLength } from 'class-validator';

export class CreateWithdrawalDto {
  /** Rupiah, positif, maksimal 2 desimal. */
  @IsNumber({ maxDecimalPlaces: 2, allowNaN: false, allowInfinity: false })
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
