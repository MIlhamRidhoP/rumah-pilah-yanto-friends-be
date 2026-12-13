import { Transform } from 'class-transformer';
import { IsIn, Length, ValidateIf } from 'class-validator';

export const PESAN_ALASAN_NONAKTIF = 'Alasan nonaktif wajib diisi (1 sampai 300 karakter)';

export class UpdateMemberStatusDto {
  @IsIn(['ACTIVE', 'INACTIVE'])
  status!: 'ACTIVE' | 'INACTIVE';

  // Pengurus tahap 3: alasan wajib saat menonaktifkan (1..300), satu pesan galat untuk kosong, bukan teks, atau terlalu panjang.
  @ValidateIf((o: UpdateMemberStatusDto) => o.status === 'INACTIVE')
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @Length(1, 300, { message: PESAN_ALASAN_NONAKTIF })
  reason?: string;
}
