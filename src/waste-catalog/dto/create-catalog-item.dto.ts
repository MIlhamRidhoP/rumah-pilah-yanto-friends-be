import { Type } from 'class-transformer';
import { IsArray, IsEnum, IsInt, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { UnitOfMeasure, WasteCatalogCategory } from '@green-community/database';
import { DECIMAL_12_2_MAX } from '../../common/validation';
import { PriceTierDto } from './price-tier.dto';

export class CreateCatalogItemDto {
  @IsOptional()
  @IsString()
  komunitasId?: string;

  @IsString()
  sku!: string;

  @IsString()
  name!: string;

  @IsEnum(WasteCatalogCategory)
  category!: WasteCatalogCategory;

  @IsEnum(UnitOfMeasure)
  uom!: UnitOfMeasure;

  @IsOptional()
  @IsString()
  exampleHints?: string;

  @IsOptional()
  @IsInt({ message: 'Harga harus berupa bilangan bulat rupiah' })
  // M6: harga yang diisi saat membuat jenis langsung ACTIVE, jadi harus > 0 (kosongkan untuk status menunggu harga).
  @Min(1, { message: 'Harga harus lebih dari Rp 0' })
  @Max(DECIMAL_12_2_MAX, { message: 'Harga terlalu besar' })
  currentPrice?: number;

  @IsOptional()
  @IsString()
  sourceRef?: string;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PriceTierDto)
  priceTiers?: PriceTierDto[];

  /** Admin A3: alasan WAJIB (5..300) bila pelaku admin global menambah jenis di katalog komunitas; diabaikan untuk Pengurus. */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
