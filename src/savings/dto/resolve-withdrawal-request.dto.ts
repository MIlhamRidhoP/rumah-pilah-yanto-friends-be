import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

export class ResolveWithdrawalRequestDto {
  @IsIn(['APPROVED', 'REJECTED'])
  status!: 'APPROVED' | 'REJECTED';

  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
