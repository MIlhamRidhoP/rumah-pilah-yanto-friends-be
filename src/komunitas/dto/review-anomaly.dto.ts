import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';

/** Kunci jenis anomali; sama dengan ANOMALY_KINDS di anomali.service.ts (dipisah agar DTO tidak mengimpor service). */
const KINDS = [
  'BERAT_TIDAK_LAZIM',
  'SETORAN_GANDA',
  'MENUNGGU_LAMA',
  'KOREKSI_BERULANG',
  'SELISIH_KERTAS',
  'PENARIKAN_DITOLAK',
  'SELISIH_PENYELESAIAN',
  'KODE_TIDAK_DI_KATALOG'
];
const ACTIONS = ['REVIEWED', 'DISMISSED'];
const REASONS = ['DATA_BENAR', 'SUDAH_DITANGANI', 'SALAH_DETEKSI', 'LAINNYA'];

export class ReviewAnomalyDto {
  @IsIn(KINDS, { message: `kind harus salah satu dari: ${KINDS.join(', ')}` })
  kind!: string;

  @IsString({ message: 'refId wajib diisi' })
  @MaxLength(120, { message: 'refId maksimal 120 karakter' })
  refId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Catatan maksimal 300 karakter' })
  note?: string;

  /** REVIEWED (bawaan) = sudah ditinjau; DISMISSED = diabaikan dengan alasan (reason wajib, divalidasi service: "Pilih alasan."). */
  @IsOptional()
  @IsIn(ACTIONS, { message: `action harus salah satu dari: ${ACTIONS.join(', ')}` })
  action?: string;

  @IsOptional()
  @IsIn(REASONS, { message: `reason harus salah satu dari: ${REASONS.join(', ')}` })
  reason?: string;

  /** Wajib bila reason = LAINNYA (divalidasi service). */
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'Alasan maksimal 200 karakter' })
  reasonText?: string;
}
