import { Transform } from 'class-transformer';
import { Length } from 'class-validator';

export const PESAN_ALASAN_KELUARKAN = 'Alasan mengeluarkan anggota wajib diisi (1 sampai 300 karakter)';

export class RemoveMemberDto {
  // Pengurus tahap 3: alasan wajib (1..300), satu pesan galat. Klien lama tanpa body ditolak 400.
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @Length(1, 300, { message: PESAN_ALASAN_KELUARKAN })
  reason!: string;
}
