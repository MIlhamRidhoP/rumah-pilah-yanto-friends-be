import { IsNumber, IsOptional, IsString, Matches, Max, MaxLength, MinLength, Min } from 'class-validator';
import { Trim } from '../../common/validation';

export class CreateProcessingRecordDto {
  @IsString({ message: 'Jenis olahan wajib dipilih' })
  @MinLength(1, { message: 'Jenis olahan wajib dipilih' })
  typeId!: string;

  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Jumlah harus berupa angka dengan maksimal 2 angka desimal' })
  @Min(0.01, { message: 'Jumlah harus lebih dari 0' })
  @Max(100000, { message: 'Jumlah melebihi batas wajar (maksimal 100.000 kg)' })
  quantityKg!: number;

  /** Tanggal produksi YYYY-MM-DD (WIB). Tidak di masa depan, maksimal mundur 1 tahun (diperiksa di service). */
  @IsString({ message: 'Tanggal produksi wajib diisi' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'Tanggal produksi harus berformat YYYY-MM-DD' })
  recordedOn!: string;

  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(300, { message: 'Catatan maksimal 300 karakter' })
  note?: string;

  /** Kunci idempoten (opsional): kirim ulang dengan kunci sama di komunitas yang sama mengembalikan catatan yang sudah ada. */
  @IsOptional()
  @IsString()
  @MinLength(8, { message: 'Kunci permintaan minimal 8 karakter' })
  @MaxLength(64, { message: 'Kunci permintaan maksimal 64 karakter' })
  @Matches(/^[A-Za-z0-9_-]+$/, { message: 'Kunci permintaan hanya boleh berisi huruf, angka, garis bawah, dan tanda hubung' })
  clientRequestId?: string;
}
