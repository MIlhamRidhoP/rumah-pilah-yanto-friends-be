import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsString } from 'class-validator';

/** Verifikasi massal. Tolak massal sengaja tidak ada: alasan penolakan diisi per setoran. */
export class BulkStatusDto {
  @IsArray({ message: 'Daftar setoran harus berupa larik' })
  @ArrayMinSize(1, { message: 'Pilih minimal satu setoran' })
  @ArrayMaxSize(100, { message: 'Maksimal 100 setoran sekali proses' })
  @ArrayUnique({ message: 'Daftar setoran tidak boleh memuat id ganda' })
  @IsString({ each: true })
  ids!: string[];

  @IsIn(['VERIFIED'], { message: 'Hanya verifikasi yang dapat diproses massal' })
  status!: 'VERIFIED';
}
