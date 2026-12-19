import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { RedemptionStatus, RewardFulfillmentMethod } from '@green-community/database';

export class QueryManageRedemptionsDto {
  @IsOptional()
  @IsIn(Object.values(RedemptionStatus))
  status?: RedemptionStatus;

  @IsOptional()
  @IsString()
  komunitasId?: string;

  @IsOptional()
  @IsIn(Object.values(RewardFulfillmentMethod))
  method?: RewardFulfillmentMethod;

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

  /** Hanya untuk /redemptions/export: csv | xlsx | pdf (divalidasi parseExportFormat). */
  @IsOptional()
  @IsString()
  format?: string;
}
