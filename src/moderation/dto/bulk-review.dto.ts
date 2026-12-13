import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export const BULK_MODERATION_MAX_ITEMS = 100;

/** Admin A4-D5: Biarkan (APPROVE) / Sembunyikan (REMOVE) banyak laporan. REMOVE wajib alasan baku (A4-D4), dicek di service. */
export class BulkReviewDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Pilih minimal satu laporan' })
  @ArrayMaxSize(BULK_MODERATION_MAX_ITEMS, { message: `Maksimal ${BULK_MODERATION_MAX_ITEMS} laporan per aksi massal` })
  @ArrayUnique()
  @IsString({ each: true })
  ids!: string[];

  @IsIn(['APPROVE', 'REMOVE'])
  action!: 'APPROVE' | 'REMOVE';

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
