import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsIn,
  IsISO8601,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested
} from 'class-validator';
import { WasteFacility as DbWasteFacility } from '@green-community/database';
import { WasteFacility } from '@green-community/types';
import { CreateWasteTransactionLineDto } from './create-waste-transaction-line.dto';

export class UpdateSelfReportDto {
  @IsOptional()
  @IsString()
  @MaxLength(500, { message: 'Catatan maksimal 500 karakter' })
  notes?: string;

  /** Keputusan tim No. 85: jenis sampah untuk koreksi sederhana setoran lama tanpa rincian barang. */
  @IsOptional()
  @IsEnum(WasteFacility)
  wasteType?: DbWasteFacility;

  @IsNumber({}, { message: 'Berat total harus berupa angka' })
  @Min(0, { message: 'Berat total tidak boleh kurang dari 0' })
  @Max(100000, { message: 'Berat total melebihi batas timbangan wajar (maksimal 100.000 kg)' })
  totalWeightKg!: number;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown>;

  /** Opsional khusus koreksi sederhana setoran lama tanpa rincian barang (No. 85); setoran berbaris tetap wajib minimal 1 baris. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CreateWasteTransactionLineDto)
  lines?: CreateWasteTransactionLineDto[];

  /** Keputusan tim No. 27: tanggal timbang boleh diubah selama setoran belum diverifikasi (SUBMITTED). */
  @IsOptional()
  @IsISO8601({}, { message: 'Tanggal timbang tidak valid' })
  weighedAt?: string;

  /** SEMENTARA (K10): hanya dipakai koreksi setoran terverifikasi saat SAVINGS_LEDGER_WRITE menyala; lihat UpdateWasteTransactionStatusDto. */
  @IsOptional()
  @IsIn(['PAKAI_KATALOG'])
  keputusanNilai?: 'PAKAI_KATALOG';

  /** Admin A1 (C8): alasan koreksi. WAJIB (5..300) bila pelaku admin global; opsional dan diabaikan untuk peran lain. */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
