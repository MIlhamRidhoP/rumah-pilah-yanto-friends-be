import { IsOptional, IsString, MaxLength } from 'class-validator';

export class DeleteUserDto {
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
