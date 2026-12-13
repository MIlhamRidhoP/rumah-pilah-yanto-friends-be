import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class UpdateWithdrawRuleDto {
  /** Syarat minimal jumlah setoran terverifikasi sebelum anggota boleh menarik tabungan. 0 = tanpa syarat. */
  @IsInt()
  @Min(0)
  @Max(52)
  withdrawMinDeposits!: number;

  /** Admin A2: alasan wajib (5..300, dicek di service) bila pelakunya Admin; diabaikan untuk Pengurus. */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
