import { IsBoolean } from 'class-validator';

export class UpdateMemberWithdrawExemptDto {
  /** true = anggota lama (bebas syarat setoran untuk tarik tabungan); false = anggota baru (syarat berlaku sampai ambang tercapai). */
  @IsBoolean()
  exempt!: boolean;
}
