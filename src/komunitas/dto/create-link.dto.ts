import { IsOptional, IsString } from 'class-validator';

export class CreateLinkDto {
  @IsString()
  linkedKomunitasId!: string;

  @IsOptional()
  @IsString()
  specialization?: string;
}
