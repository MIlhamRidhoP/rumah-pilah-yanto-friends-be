import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsInt, IsString, Max, Min } from 'class-validator';

export const BULK_ARTICLES_MAX_ITEMS = 100;

/** Admin A4-D5: Arsip/Publikasikan banyak konten PUSAT sekaligus. */
export class BulkArticleStatusDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Pilih minimal satu konten' })
  @ArrayMaxSize(BULK_ARTICLES_MAX_ITEMS, { message: `Maksimal ${BULK_ARTICLES_MAX_ITEMS} konten per aksi massal` })
  @ArrayUnique()
  @IsString({ each: true })
  ids!: string[];

  @IsIn(['ARSIP', 'TAYANG'])
  status!: 'ARSIP' | 'TAYANG';
}

/** Admin A4: satu baris urutan FAQ. */
export class ReorderFaqItemDto {
  @IsString()
  id!: string;

  @IsInt()
  @Min(0)
  @Max(100000)
  sortOrder!: number;
}
