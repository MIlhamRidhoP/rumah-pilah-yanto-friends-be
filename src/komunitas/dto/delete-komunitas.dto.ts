import { IsOptional, IsString, MaxLength } from 'class-validator';

export class DeleteKomunitasDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
