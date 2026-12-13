import { IsArray, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

const MODERATION_STATUSES = ['PENDING', 'APPROVED', 'REMOVED'] as const;

export class UpdatePostAdminDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  content?: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mediaUrls?: string[];

  @IsOptional()
  @IsIn(MODERATION_STATUSES)
  status?: (typeof MODERATION_STATUSES)[number];

  /** Recorded alongside the moderator + timestamp whenever `status` is changed. */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan moderasi maksimal 300 karakter' })
  reason?: string;
}
