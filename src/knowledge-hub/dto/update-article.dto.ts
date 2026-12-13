import { PartialType } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength } from 'class-validator';
import { CreateArticleDto } from './create-article.dto';

/** Semua field opsional. `komunitasId: ""` melepas komunitas pemilik (kembali menjadi milik pusat). */
export class UpdateArticleDto extends PartialType(CreateArticleDto) {
  /** Admin A4-D6: alasan wajib 5..300 saat Admin mengarsipkan konten komunitas lewat `status: ARSIP` (dicek di service). */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
