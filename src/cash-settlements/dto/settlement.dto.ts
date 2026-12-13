import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Max,
  Min,
  ValidateNested,
  ValidationArguments,
  ValidationOptions,
  registerDecorator
} from 'class-validator';

/** Batas atas wajar uang yang diterima dari bank sampah: Rp 1 triliun (di atasnya hampir pasti salah ketik). */
export const MAKS_UANG_DITERIMA = 1_000_000_000_000;
const PESAN_MAKS_UANG = 'Uang yang diterima maksimal Rp 1.000.000.000.000';

export class PreviewSettlementDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsString({ each: true })
  transactionIds!: string[];

  /** Total rupiah the petugas received from the bank sampah for these deposits. */
  @IsInt()
  @Min(1)
  @Max(MAKS_UANG_DITERIMA, { message: PESAN_MAKS_UANG })
  totalReceived!: number;
}

export class SettlementItemDto {
  @IsString()
  transactionId!: string;

  @IsInt()
  @Min(1)
  @Max(MAKS_UANG_DITERIMA, { message: PESAN_MAKS_UANG })
  finalAmount!: number;
}

export class ConfirmSettlementDto {
  @IsInt()
  @Min(1)
  @Max(MAKS_UANG_DITERIMA, { message: PESAN_MAKS_UANG })
  totalReceived!: number;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => SettlementItemDto)
  items!: SettlementItemDto[];

  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;

  // Pengurus tahap 2: tujuan setoran dan data timbang akhir di bank. Semua opsional agar alur lama tetap jalan.
  @IsOptional()
  @IsIn(['BANK_INDUK', 'PENGEPUL'])
  destinationType?: 'BANK_INDUK' | 'PENGEPUL';

  @IsOptional()
  @IsString()
  @MaxLength(100)
  destinationName?: string;

  /** Berat akhir yang diterima bank (kg). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0.001)
  @Max(1000000)
  finalWeightKg?: number;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000000)
  bankPricePerKg?: number;

  /** Total uang menurut bank (rupiah). */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1000000000)
  bankTotalPrice?: number;

  /** URL hasil /media/upload (folder cash-receipts). */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  receiptPhotoUrl?: string;
}

const ALASAN_WAJIB = 'Alasan pembatalan wajib diisi';
const ALASAN_TERLALU_PANJANG = 'Alasan pembatalan maksimal 300 karakter';

/** Satu validator dengan satu pesan yang relevan (kosong/bukan teks -> wajib diisi; >300 -> terlalu panjang), bukan tiga pesan sekaligus. */
function IsAlasanPembatalan(options?: ValidationOptions) {
  return (object: object, propertyName: string) =>
    registerDecorator({
      name: 'isAlasanPembatalan',
      target: object.constructor,
      propertyName,
      options,
      validator: {
        validate: (value: unknown) => typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= 300,
        defaultMessage: (args?: ValidationArguments) => {
          const v = args?.value;
          return typeof v === 'string' && v.trim().length > 300 ? ALASAN_TERLALU_PANJANG : ALASAN_WAJIB;
        }
      }
    });
}

export class CancelSettlementDto {
  @IsAlasanPembatalan()
  reason!: string;
}

/** Query daftar penyelesaian: paginasi kursor opsional. Tanpa `limit`/`cursor` respons tetap array lama (maks. 100). */
export class ListSettlementsQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
