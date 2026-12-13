import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsISO8601,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested
} from 'class-validator';
import { WasteFacility } from '@green-community/database';
import { CreateWasteTransactionLineDto } from './create-waste-transaction-line.dto';

export class CreateWasteTransactionDto {
  @IsString()
  komunitasId!: string;

  @IsOptional()
  @IsString()
  anggotaMembershipId?: string;

  /** Keputusan tim No. 43: keanggotaan staf (PENGURUS/PETUGAS) yang sedang aktif mencatat. */
  @IsOptional()
  @IsString()
  recordedByMembershipId?: string;

  /** Optional when every line specifies its own wasteType. Otherwise required as the default type applied to lines without one. */
  @IsOptional()
  @IsIn(Object.values(WasteFacility))
  wasteType?: WasteFacility;

  @IsOptional()
  @IsString()
  @MaxLength(500, { message: 'Catatan maksimal 500 karakter' })
  notes?: string;

  // D21: hanya alamat http/https; `javascript:` dan sejenisnya ditolak.
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @IsUrl(
    { protocols: ['http', 'https'], require_protocol: true, require_tld: false },
    { message: 'URL foto harus diawali http:// atau https://' }
  )
  photoUrl?: string;

  /**
   * Kunci idempoten dari klien (S1): kirim ulang dengan kunci yang sama di komunitas yang sama mengembalikan setoran yang sudah ada,
   * tanpa membuat baru dan tanpa efek samping ganda. Kosong = perilaku lama.
   */
  @IsOptional()
  @IsString()
  @MinLength(8, { message: 'Kunci permintaan minimal 8 karakter' })
  @MaxLength(64, { message: 'Kunci permintaan maksimal 64 karakter' })
  @Matches(/^[A-Za-z0-9_-]+$/, { message: 'Kunci permintaan hanya boleh berisi huruf, angka, garis bawah, dan tanda hubung' })
  clientRequestId?: string;

  @IsNumber({}, { message: 'Berat total harus berupa angka' })
  @Min(0, { message: 'Berat total tidak boleh kurang dari 0' })
  @Max(100000, { message: 'Berat total melebihi batas timbangan wajar (maksimal 100.000 kg)' })
  totalWeightKg!: number;

  /** Tanggal timbang (ISO 8601). Kosong = sekarang. Boleh mundur sampai 1 tahun, tidak boleh di masa depan (batas diperiksa di service). */
  @IsOptional()
  @IsISO8601({ strict: true }, { message: 'Tanggal timbang harus berupa tanggal yang valid' })
  weighedAt?: string;

  /**
   * Asal pencatatan untuk statistik Petugas: 'KERTAS' (Input dari kertas, weighedAt = tanggal sesi) atau 'LANGSUNG'.
   * Disimpan di `metadata.sumber`; tidak mengubah validasi, poin, ledger, maupun idempotensi.
   */
  @IsOptional()
  @IsIn(['LANGSUNG', 'KERTAS'], { message: "Sumber harus 'LANGSUNG' atau 'KERTAS'" })
  sumber?: 'LANGSUNG' | 'KERTAS';

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateWasteTransactionLineDto)
  lines!: CreateWasteTransactionLineDto[];
}
