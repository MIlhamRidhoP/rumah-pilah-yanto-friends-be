import { Transform } from 'class-transformer';
import { IsIn, IsOptional, Length } from 'class-validator';

export class UpdateMemberRoleDto {
  @IsIn(['ANGGOTA', 'PETUGAS', 'PENGURUS'], { message: 'Peran harus ANGGOTA, PETUGAS, atau PENGURUS' })
  role!: 'ANGGOTA' | 'PETUGAS' | 'PENGURUS';

  // Alasan opsional (1..300) dicatat di jejak audit dan notifikasi.
  @IsOptional()
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @Length(1, 300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
