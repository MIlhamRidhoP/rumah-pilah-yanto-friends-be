import { IsString, MaxLength, MinLength } from 'class-validator';

export class UpdateCommentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1000, { message: 'Komentar maksimal 1000 karakter' })
  content!: string;
}
