import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Admin A4-D1: alasan hapus hadiah (wajib 5..300 bila Admin menghapus hadiah komunitas buatan Pengurus; dicek di service). */
export class RemoveRewardDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
