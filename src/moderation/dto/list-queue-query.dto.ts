import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

const MODERATION_STATUSES = ['PENDING', 'APPROVED', 'REMOVED'] as const;
const MODERATION_TARGET_TYPES = ['POST', 'COMMENT', 'RATING'] as const;

export class ListQueueQueryDto {
  @IsOptional()
  @IsIn(MODERATION_STATUSES)
  status?: (typeof MODERATION_STATUSES)[number];

  @IsOptional()
  @IsIn(MODERATION_TARGET_TYPES)
  targetType?: (typeof MODERATION_TARGET_TYPES)[number];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;

  /** Admin A4: persempit ke satu komunitas (pagar wilayah berlaku). */
  @IsOptional()
  @IsString()
  komunitasId?: string;

  /** Admin A4: cari di isi konten yang dilaporkan dan alasan laporan. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;
}
