import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class UpdateUserStatusDto {
  @IsIn(['ACTIVE', 'INACTIVE', 'SUSPENDED'])
  status!: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED';

  /** Admin A2 (D2): alasan wajib 5..300 (dicek di controller). */
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
