import { IsIn, IsString, MaxLength } from 'class-validator';

/** Admin A3-D6: impor CSV katalog acuan. `pratinjau` tidak menulis; `terapkan` membuat item. */
export class ImportCatalogDto {
  @IsString({ message: 'csv harus berupa teks' })
  @MaxLength(90_000, { message: 'Berkas CSV terlalu besar' })
  csv!: string;

  @IsIn(['pratinjau', 'terapkan'], { message: 'mode harus pratinjau atau terapkan' })
  mode!: 'pratinjau' | 'terapkan';
}
