import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { MARKET_CATEGORIES, MARKET_PRODUCT_STATUSES } from './product.dto';

class PagingDto {
  @IsOptional()
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number;

  @IsOptional()
  @Transform(({ value }) => Number(value))
  @IsInt()
  @Min(1)
  @Max(100)
  pageSize?: number;
}

export class ProductListQueryDto extends PagingDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @IsIn(MARKET_CATEGORIES)
  category?: (typeof MARKET_CATEGORIES)[number];

  /** true = hanya produk "Dari olahan". */
  @IsOptional()
  @Transform(({ value }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : value))
  @IsBoolean()
  fromProcessing?: boolean;
}

export class ManageProductsQueryDto extends PagingDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @IsIn(MARKET_PRODUCT_STATUSES)
  status?: (typeof MARKET_PRODUCT_STATUSES)[number];

  /** true = hanya produk "Dari olahan". */
  @IsOptional()
  @Transform(({ value }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : value))
  @IsBoolean()
  fromProcessing?: boolean;
}

export class MyOrdersQueryDto extends PagingDto {
  /** true = hanya pesanan berjalan (Menunggu konfirmasi dan Dikonfirmasi). */
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  active?: boolean;
}

export class ManageOrdersQueryDto extends PagingDto {
  @IsOptional()
  @IsIn(['PENDING', 'CONFIRMED', 'COMPLETED', 'REJECTED', 'CANCELLED'])
  status?: 'PENDING' | 'CONFIRMED' | 'COMPLETED' | 'REJECTED' | 'CANCELLED';
}

export class OrdersSummaryQueryDto {
  /** YYYY-MM (bulan WIB); bawaan bulan sekarang. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'Bulan harus berformat YYYY-MM' })
  month?: string;
}
