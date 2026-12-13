import { IsOptional, IsString, MaxLength } from 'class-validator';

export class SuspendKomunitasDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
