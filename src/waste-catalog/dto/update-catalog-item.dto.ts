import { Transform } from 'class-transformer';
import { IsEnum, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { CatalogItemStatus, UnitOfMeasure, WasteCatalogCategory } from '@green-community/database';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export class UpdateCatalogItemDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Nama item wajib diisi' })
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsEnum(WasteCatalogCategory)
  category?: WasteCatalogCategory;

  @IsOptional()
  @IsEnum(UnitOfMeasure)
  uom?: UnitOfMeasure;

  @IsOptional()
  @IsString()
  exampleHints?: string;

  @IsOptional()
  @IsEnum(CatalogItemStatus)
  status?: CatalogItemStatus;

  /** Admin A3: alasan WAJIB (5..300) bila pelaku admin global mengubah katalog komunitas; diabaikan untuk Pengurus. */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
