import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';

export class CreateCommentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1000, { message: 'Komentar maksimal 1000 karakter' })
  content!: string;

  @IsOptional()
  @IsString()
  @MinLength(1, { message: 'parentId tidak boleh kosong' })
  @MaxLength(64, { message: 'parentId terlalu panjang' })
  parentId?: string;
}
