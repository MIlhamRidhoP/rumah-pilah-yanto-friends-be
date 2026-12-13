import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { KNOWLEDGE_KINDS, KNOWLEDGE_STATUSES } from './create-article.dto';

export class ListArticlesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(50)
  tag?: string;

  /** Kata kunci (alias `q`). Maksimal 5 kata dipakai. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsIn(KNOWLEDGE_KINDS)
  kind?: (typeof KNOWLEDGE_KINDS)[number];

  /** Kode katalog (`sku`) terkait, mis. untuk tautan "Cara memilah" di Daftar Harga. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  kode?: string;

  /** Admin A4: pemilik konten, PUSAT (komunitasId kosong) atau KOMUNITAS. */
  @IsOptional()
  @IsIn(['PUSAT', 'KOMUNITAS'])
  owner?: 'PUSAT' | 'KOMUNITAS';

  /** Admin A4: hanya konten milik komunitas ini (pagar wilayah berlaku). */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  komunitasId?: string;

  /** Hanya admin: ikut menampilkan draft dan arsip. */
  @IsOptional()
  @Transform(({ value }) => value === 'true' || value === true)
  @IsBoolean()
  includeUnpublished?: boolean;

  @IsOptional()
  @IsIn(KNOWLEDGE_STATUSES)
  status?: (typeof KNOWLEDGE_STATUSES)[number];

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
