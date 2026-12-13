import { IsString, MaxLength, MinLength } from 'class-validator';
import { Trim } from '../../common/validation';

/** Alasan menyembunyikan post/komentar (wajib, 5-300 karakter): dikirim ke penulis dan dicatat di jejak audit. */
export class HideContentDto {
  @Trim()
  @IsString({ message: 'Alasan wajib diisi' })
  @MinLength(5, { message: 'Alasan minimal 5 karakter' })
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason!: string;
}
