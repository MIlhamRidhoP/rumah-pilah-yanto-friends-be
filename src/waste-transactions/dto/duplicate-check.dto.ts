import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsISO8601, IsNumber, IsOptional, IsString, Max, Min, ValidateNested } from 'class-validator';
import { CreateWasteTransactionLineDto } from './create-waste-transaction-line.dto';

/** Subset CreateWasteTransactionDto untuk pratinjau deteksi duplikat (POST /waste-transactions/duplicate-check). Hanya membaca. */
export class DuplicateCheckDto {
  @IsString()
  komunitasId!: string;

  @IsOptional()
  @IsString()
  anggotaMembershipId?: string;

  @IsNumber({}, { message: 'Berat total harus berupa angka' })
  @Min(0, { message: 'Berat total tidak boleh kurang dari 0' })
  @Max(100000, { message: 'Berat total melebihi batas timbangan wajar (maksimal 100.000 kg)' })
  totalWeightKg!: number;

  @IsOptional()
  @IsISO8601({ strict: true }, { message: 'Tanggal timbang harus berupa tanggal yang valid' })
  weighedAt?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateWasteTransactionLineDto)
  lines!: CreateWasteTransactionLineDto[];
}

export interface DuplicateEntry {
  id: string;
  createdAt: string;
  weighedAt: string;
  status: string;
  recordedByName: string | null;
  totalWeightKg: number;
  totalValue: number;
}
