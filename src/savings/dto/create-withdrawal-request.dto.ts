import { IsNumber, IsOptional, IsPositive, IsString, MaxLength } from 'class-validator';

export class CreateWithdrawalRequestDto {
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Nominal harus angka (maksimal 2 desimal)' })
  @IsPositive({ message: 'Nominal pencairan harus lebih dari nol' })
  amount!: number;

  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Catatan maksimal 300 karakter' })
  note?: string;
}
