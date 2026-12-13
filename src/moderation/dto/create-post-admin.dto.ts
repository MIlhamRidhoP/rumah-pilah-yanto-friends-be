import { IsArray, IsOptional, IsString, MinLength } from 'class-validator';

export class CreatePostAdminDto {
  @IsOptional()
  @IsString()
  komunitasId?: string;

  @IsString()
  @MinLength(1)
  content!: string;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  mediaUrls?: string[];
}
