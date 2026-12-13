import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested
} from 'class-validator';

export const MAX_LINES = 20;
export const MAX_QTY = 9999;
export const MAX_NOTE = 300;

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Hanya produk dan jumlah. Harga, subtotal, nama, dan satuan dari klien tidak diterima (dibuang oleh whitelist) dan harga selalu dari database. */
export class OrderItemDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  productId!: string;

  @IsInt()
  @Min(1)
  @Max(MAX_QTY)
  qty!: number;
}

export class CreateOrderDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_LINES)
  @ValidateNested({ each: true })
  @Type(() => OrderItemDto)
  items!: OrderItemDto[];

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(MAX_NOTE)
  note?: string;

  /** Dibuat klien per percobaan kirim; kirim ulang dengan kunci sama mengembalikan pesanan yang sama. */
  @IsString()
  @Length(8, 64)
  @Matches(/^[A-Za-z0-9_-]+$/, { message: 'idempotencyKey hanya huruf, angka, garis bawah, dan strip' })
  idempotencyKey!: string;

  /** Prasyarat (bukan sumber harga): total yang dilihat pembeli. Bila beda dari hitungan server, kirim ditolak 409 HARGA_BERUBAH. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000_000_000)
  expectedTotal?: number;
}

/** PDF Ilham 4.1 (F2): pesanan Pasar dicatat langsung oleh Pengurus/admin atas nama anggota aktif komunitas ini. */
export class CreateDirectOrderDto extends CreateOrderDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  buyerMembershipId!: string;
}

export const ORDER_TARGET_STATUSES = ['CONFIRMED', 'REJECTED', 'COMPLETED', 'CANCELLED'] as const;

export class ChangeOrderStatusDto {
  @IsIn(ORDER_TARGET_STATUSES)
  status!: (typeof ORDER_TARGET_STATUSES)[number];

  /** Alasan tolak (WAJIB saat status REJECTED, dicek di service) atau batal (opsional). Tidak dimasukkan ke teks notifikasi. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(MAX_NOTE)
  reason?: string;
}
