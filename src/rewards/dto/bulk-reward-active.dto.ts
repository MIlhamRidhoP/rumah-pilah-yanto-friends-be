import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

export const BULK_REWARDS_MAX_ITEMS = 100;

/** Admin A4-D5: aktif/nonaktif banyak hadiah sekaligus. Alasan wajib 5..300 dicek di service (Admin). */
export class BulkRewardActiveDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Pilih minimal satu hadiah' })
  @ArrayMaxSize(BULK_REWARDS_MAX_ITEMS, { message: `Maksimal ${BULK_REWARDS_MAX_ITEMS} hadiah per aksi massal` })
  @ArrayUnique()
  @IsString({ each: true })
  ids!: string[];

  @IsBoolean()
  isActive!: boolean;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
