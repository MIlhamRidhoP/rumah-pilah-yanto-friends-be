import { IsNumber, IsOptional, IsPositive, IsString, Max, MaxLength, Min } from 'class-validator';
import { DECIMAL_12_2_MAX } from '../../common/validation';

export class CreateWithdrawalRequestDto {
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Nominal harus angka (maksimal 2 desimal)' })
  @Min(0.01, { message: 'Nominal minimal Rp 0,01' })
  @Max(DECIMAL_12_2_MAX, { message: 'Nominal melebihi batas wajar' })
  @IsPositive({ message: 'Nominal pencairan harus lebih dari nol' })
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Catatan maksimal 300 karakter' })
  note?: string;
}
