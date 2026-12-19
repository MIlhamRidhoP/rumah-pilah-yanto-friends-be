import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

export const CORRECTION_REQUEST_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;

export class QueryCorrectionRequestsDto {
  @IsOptional()
  @IsIn(CORRECTION_REQUEST_STATUSES)
  status?: (typeof CORRECTION_REQUEST_STATUSES)[number];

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
  @Max(100, { message: 'Ukuran halaman maksimal 100' })
  pageSize?: number;
}
