import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { RewardCategory } from '@green-community/database';

export class QueryRewardsDto {
  @IsOptional()
  @IsIn(Object.values(RewardCategory))
  category?: RewardCategory;

  @IsOptional()
  @Type(() => Boolean)
  @IsBoolean()
  includeUnavailable?: boolean;

  /** Persempit ke hadiah global + hadiah komunitas ini (anggota hanya boleh komunitasnya sendiri; selain itu 403). */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  komunitasId?: string;
}
