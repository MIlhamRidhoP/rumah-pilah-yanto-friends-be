import { IsOptional, IsString, MaxLength } from 'class-validator';

/** Admin A4-D1: alasan untuk hapus event / bagikan poin oleh Admin (wajib 5..300 untuk event komunitas buatan Pengurus; dicek di service). */
export class EventAdminReasonDto {
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
