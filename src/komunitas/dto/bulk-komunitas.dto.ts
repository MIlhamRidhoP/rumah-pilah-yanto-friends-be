import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsOptional, IsString, MaxLength } from 'class-validator';

export const BULK_MAX_ITEMS = 100;

/** Admin A2-D6: aksi massal tangguhkan/pulihkan komunitas. Alasan wajib 5..300 dicek di service. */
export class BulkKomunitasDto {
  @IsArray()
  @ArrayMinSize(1, { message: 'Pilih minimal satu komunitas' })
  @ArrayMaxSize(BULK_MAX_ITEMS, { message: `Maksimal ${BULK_MAX_ITEMS} komunitas per aksi massal` })
  @ArrayUnique()
  @IsString({ each: true })
  komunitasIds!: string[];

  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
