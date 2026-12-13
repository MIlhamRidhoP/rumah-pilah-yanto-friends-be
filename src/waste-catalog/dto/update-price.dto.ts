import { Type } from 'class-transformer';
import { IsArray, IsInt, IsISO8601, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { DECIMAL_12_2_MAX } from '../../common/validation';
import { PriceTierDto } from './price-tier.dto';

export class UpdatePriceDto {
  @IsInt({ message: 'Harga harus berupa bilangan bulat rupiah' })
  @Min(0, { message: 'Harga tidak boleh kurang dari 0' })
  @Max(DECIMAL_12_2_MAX, { message: 'Harga terlalu besar' })
  price!: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PriceTierDto)
  priceTiers?: PriceTierDto[];

  /**
   * Pengurus tahap 5 (keputusan pemilik 11 Des No. 11): "berlaku mulai". Tanggal saja (YYYY-MM-DD, awal hari WIB) atau ISO 8601.
   * Kosong/hari ini/sekarang = berlaku langsung (perilaku lama). Tidak boleh sebelum hari ini 00.00 WIB; masa depan maksimal 366 hari.
   */
  @IsOptional()
  @IsISO8601({}, { message: 'Tanggal berlaku harus berformat tanggal ISO 8601' })
  effectiveFrom?: string;

  /** Admin A3: alasan WAJIB (5..300) bila pelaku admin global mengubah katalog komunitas; diabaikan untuk Pengurus. */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
