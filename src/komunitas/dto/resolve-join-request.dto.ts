import { Transform } from 'class-transformer';
import { IsIn, Length, ValidateIf } from 'class-validator';

export const PESAN_ALASAN_TOLAK = 'Alasan penolakan wajib diisi (1 sampai 300 karakter)';

export class ResolveJoinRequestDto {
  @IsIn(['APPROVED', 'REJECTED'])
  status!: 'APPROVED' | 'REJECTED';

  // Keputusan tim No. 34: alasan penolakan (pilihan baku atau tulisan sendiri pengurus). Pengurus tahap 3: WAJIB 1..300 saat menolak.
  @ValidateIf((o: ResolveJoinRequestDto) => o.status === 'REJECTED')
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @Length(1, 300, { message: PESAN_ALASAN_TOLAK })
  reason?: string;
}
