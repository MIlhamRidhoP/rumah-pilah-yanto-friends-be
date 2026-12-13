import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { KNOWLEDGE_STATUSES } from './create-article.dto';

export class SetStatusDto {
  @IsIn(KNOWLEDGE_STATUSES)
  status!: (typeof KNOWLEDGE_STATUSES)[number];

  /** Admin A4-D6: alasan wajib 5..300 saat Admin mengarsipkan konten komunitas (dicek di service). */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
