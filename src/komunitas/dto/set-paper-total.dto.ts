import { IsInt, Max, Min, ValidateIf } from 'class-validator';

export class SetPaperTotalDto {
  /** Total rupiah di kertas untuk sesi ini. null = hapus. */
  @ValidateIf((_o, value) => value !== null)
  @IsInt({ message: 'Total di kertas harus bilangan bulat rupiah' })
  @Min(0, { message: 'Total di kertas tidak boleh kurang dari 0' })
  @Max(1_000_000_000, { message: 'Total di kertas melebihi batas wajar (maksimal Rp 1.000.000.000)' })
  amount!: number | null;
}
