import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class UpdatePointRulesDto {
  @IsInt()
  @Min(0)
  @Max(100000)
  pointsPerKg!: number;

  @IsInt()
  @Min(0)
  @Max(100000)
  keaktifanPoints!: number;

  @IsInt()
  @Min(0)
  @Max(100000)
  eventPoints!: number;

  /** Admin A3-D10: alasan opsional (masuk audit POINT_RULES_UPDATED). */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
