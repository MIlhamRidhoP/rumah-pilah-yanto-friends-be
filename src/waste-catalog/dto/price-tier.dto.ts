import { IsNumber, Max, Min } from 'class-validator';
import { DECIMAL_12_2_MAX } from '../../common/validation';

export class PriceTierDto {
  @IsNumber()
  @Min(0)
  minQty!: number;

  @IsNumber()
  @Min(0)
  @Max(DECIMAL_12_2_MAX, { message: 'Harga terlalu besar' })
  price!: number;
}
