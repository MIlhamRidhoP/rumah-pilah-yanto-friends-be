import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { UnitOfMeasure, WasteFacility } from '@green-community/database';

export class CreateWasteTransactionLineDto {
  @IsOptional()
  @IsString()
  catalogItemId?: string;

  @IsString()
  @MaxLength(200, { message: 'Nama material maksimal 200 karakter' })
  material!: string;

  /** Defaults to the transaction's top-level wasteType. Set per-line to let one transaction span several waste types (e.g. a self-report covering Plastik + Organik). */
  @IsOptional()
  @IsIn(Object.values(WasteFacility))
  wasteType?: WasteFacility;

  @IsNumber({}, { message: 'Jumlah harus berupa angka' })
  @Min(0, { message: 'Jumlah tidak boleh kurang dari 0' })
  @Max(100000, { message: 'Jumlah melebihi batas wajar (maksimal 100.000)' })
  qty!: number;

  @IsIn(Object.values(UnitOfMeasure))
  uom!: UnitOfMeasure;

  @IsNumber({}, { message: 'Harga satuan harus berupa angka' })
  @Min(0, { message: 'Harga satuan tidak boleh kurang dari 0' })
  unitPrice!: number;

  /** Defaults to OUTPUT. Balance-check types (Campur, Insenerator, Metal) and Bijih Plastik production also record INPUT lines for raw material consumed. */
  @IsOptional()
  @IsIn(['INPUT', 'OUTPUT'])
  direction?: 'INPUT' | 'OUTPUT';

  /** PDF Ilham 6.1 (F5): rincian beberapa kali timbang per jenis; divalidasi di service agar cocok dengan qty dan satuan. */
  @IsOptional()
  @IsArray({ message: 'Rincian timbangan harus berupa daftar angka' })
  @ArrayMinSize(1, { message: 'Rincian timbangan minimal satu angka' })
  @ArrayMaxSize(50, { message: 'Rincian timbangan maksimal 50 kali per jenis' })
  @IsNumber({ maxDecimalPlaces: 2 }, { each: true, message: 'Setiap angka timbangan harus angka valid maksimal 2 desimal' })
  weighings?: number[];
}
