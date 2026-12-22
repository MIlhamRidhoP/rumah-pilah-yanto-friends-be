import { IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class RedeemRewardDto {
  @IsString()
  membershipId!: string;

  /** Kunci idempoten (opsional): kirim ulang dengan kunci sama mengembalikan penukaran yang sudah ada, tanpa memotong poin lagi. */
  @IsOptional()
  @IsString()
  @MinLength(8, { message: 'Kunci permintaan minimal 8 karakter' })
  @MaxLength(64, { message: 'Kunci permintaan maksimal 64 karakter' })
  @Matches(/^[A-Za-z0-9_-]+$/, { message: 'Kunci permintaan hanya boleh berisi huruf, angka, garis bawah, dan tanda hubung' })
  clientRequestId?: string;
}
