import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested
} from 'class-validator';

export const SALE_CHANNELS = ['BANK_SAMPAH_INDUK', 'PENGEPUL'] as const;
export type SaleChannelValue = (typeof SALE_CHANNELS)[number];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class SaleLineDto {
  @IsString({ message: 'itemId wajib diisi' })
  itemId!: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Berat maksimal 2 angka desimal' })
  @Min(0.01, { message: 'Berat harus lebih dari 0' })
  @Max(1_000_000, { message: 'Berat melebihi batas wajar' })
  quantityKg!: number;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'Harga maksimal 2 angka desimal' })
  @Min(0, { message: 'Harga tidak boleh negatif' })
  @Max(10_000_000, { message: 'Harga per kg melebihi batas wajar' })
  pricePerKg!: number;
}

export class CreateSaleDto {
  @IsIn(SALE_CHANNELS, { message: 'channel harus BANK_SAMPAH_INDUK atau PENGEPUL' })
  channel!: SaleChannelValue;

  @Transform(trim)
  @IsString()
  @MinLength(1, { message: 'Nama pembeli wajib diisi' })
  @MaxLength(120, { message: 'Nama pembeli maksimal 120 karakter' })
  buyerName!: string;

  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'soldAt harus berformat YYYY-MM-DD' })
  soldAt!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(300, { message: 'Catatan maksimal 300 karakter' })
  note?: string;

  @IsArray()
  @ArrayMinSize(1, { message: 'Pilih minimal satu jenis' })
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => SaleLineDto)
  lines!: SaleLineDto[];

  /** Kunci idempoten (opsional): kirim ulang dengan kunci sama di komunitas yang sama mengembalikan penjualan yang sudah ada. */
  @IsOptional()
  @IsString()
  @MinLength(8, { message: 'Kunci permintaan minimal 8 karakter' })
  @MaxLength(64, { message: 'Kunci permintaan maksimal 64 karakter' })
  @Matches(/^[A-Za-z0-9_-]+$/, { message: 'Kunci permintaan hanya boleh berisi huruf, angka, garis bawah, dan tanda hubung' })
  clientRequestId?: string;
}

export class CancelSaleDto {
  @Transform(trim)
  @IsString({ message: 'Alasan wajib diisi' })
  @MinLength(5, { message: 'Alasan wajib diisi (minimal 5 karakter)' })
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason!: string;
}

export class QuerySalesDto {
  @IsOptional()
  @IsIn(['ACTIVE', 'CANCELLED'], { message: 'status harus ACTIVE atau CANCELLED' })
  status?: 'ACTIVE' | 'CANCELLED';

  @IsOptional()
  @IsIn(SALE_CHANNELS, { message: 'channel harus BANK_SAMPAH_INDUK atau PENGEPUL' })
  channel?: SaleChannelValue;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from harus berformat YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to harus berformat YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'page harus bilangan bulat' })
  @Min(1)
  @Max(100000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'pageSize harus bilangan bulat' })
  @Min(1)
  @Max(100, { message: 'pageSize maksimal 100' })
  pageSize?: number;
}

export class QueryBuyersDto {
  @IsOptional()
  @IsIn(SALE_CHANNELS, { message: 'channel harus BANK_SAMPAH_INDUK atau PENGEPUL' })
  channel?: SaleChannelValue;
}
