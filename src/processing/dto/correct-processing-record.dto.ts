import { IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { Trim } from '../../common/validation';

/** Alasan koreksi/hapus catatan olahan: wajib, 5-300 karakter (dicatat di riwayat koreksi dan jejak audit). */
export class RemoveProcessingRecordDto {
  @Trim()
  @IsString({ message: 'Alasan wajib diisi' })
  @MinLength(5, { message: 'Alasan minimal 5 karakter' })
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason!: string;
}

/** Koreksi catatan olahan (Pengurus tahap 6): isi hanya yang diubah. Alasan wajib. */
export class CorrectProcessingRecordDto extends RemoveProcessingRecordDto {
  @IsOptional()
  @IsString({ message: 'Jenis olahan tidak valid' })
  @MinLength(1, { message: 'Jenis olahan tidak valid' })
  typeId?: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Jumlah harus berupa angka dengan maksimal 2 angka desimal' })
  @Min(0.01, { message: 'Jumlah harus lebih dari 0' })
  @Max(100000, { message: 'Jumlah melebihi batas wajar (maksimal 100.000 kg)' })
  quantityKg?: number;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Tanggal produksi harus berformat YYYY-MM-DD' })
  recordedOn?: string;

  /** Teks catatan; string kosong atau null menghapus catatan. */
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @Trim()
  @IsString()
  @MaxLength(300, { message: 'Catatan maksimal 300 karakter' })
  note?: string | null;
}
