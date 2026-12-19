import { ArrayMaxSize, IsArray, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class UpdatePostDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(5000, { message: 'Isi postingan maksimal 5000 karakter' })
  content?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4, { message: 'Maksimal 4 foto per postingan' })
  @IsString({ each: true })
  mediaUrls?: string[];
}
