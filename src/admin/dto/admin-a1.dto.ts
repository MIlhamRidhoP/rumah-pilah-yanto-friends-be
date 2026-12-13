import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';

export const REVIEW_BULK_MAX_ITEMS = 200;
export const REVIEW_BULK_ACTIONS = ['DITINJAU', 'DIABAIKAN'] as const;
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
const REASONS = ['DATA_BENAR', 'SUDAH_DITANGANI', 'SALAH_DETEKSI', 'LAINNYA'];

export class ReviewBulkItemDto {
  @IsString({ message: 'komunitasId wajib diisi' })
  @MaxLength(60)
  komunitasId!: string;

  @IsIn(KINDS, { message: `kind harus salah satu dari: ${KINDS.join(', ')}` })
  kind!: string;

  @IsString({ message: 'refId wajib diisi' })
  @MaxLength(120, { message: 'refId maksimal 120 karakter' })
  refId!: string;
}

export class ReviewBulkDto {
  @IsArray({ message: 'items wajib berupa daftar' })
  @ArrayMinSize(1, { message: 'Pilih minimal satu anomali' })
  @ArrayMaxSize(REVIEW_BULK_MAX_ITEMS, { message: `Maksimal ${REVIEW_BULK_MAX_ITEMS} anomali sekali proses` })
  @ValidateNested({ each: true })
  @Type(() => ReviewBulkItemDto)
  items!: ReviewBulkItemDto[];

  @IsIn([...REVIEW_BULK_ACTIONS], { message: `action harus salah satu dari: ${REVIEW_BULK_ACTIONS.join(', ')}` })
  action!: 'DITINJAU' | 'DIABAIKAN';

  /** Wajib untuk DIABAIKAN (400 "Pilih alasan."); untuk DITINJAU opsional. */
  @IsOptional()
  @IsIn(REASONS, { message: `reason harus salah satu dari: ${REASONS.join(', ')}` })
  reason?: string;

  /** Wajib bila reason = LAINNYA; untuk DITINJAU dipakai sebagai catatan. Maksimal 200. */
  @IsOptional()
  @IsString()
  @MaxLength(200, { message: 'Alasan maksimal 200 karakter' })
  reasonText?: string;
}

export class CancelReviewBulkDto {
  @IsArray({ message: 'items wajib berupa daftar' })
  @ArrayMinSize(1, { message: 'Pilih minimal satu anomali' })
  @ArrayMaxSize(REVIEW_BULK_MAX_ITEMS, { message: `Maksimal ${REVIEW_BULK_MAX_ITEMS} anomali sekali proses` })
  @ValidateNested({ each: true })
  @Type(() => ReviewBulkItemDto)
  items!: ReviewBulkItemDto[];
}
