import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested
} from 'class-validator';
import { TanpaTandaKurung } from '../../common/validation';

export const MARKET_CATEGORIES = ['OLAHAN', 'PILAHAN'] as const;
export const MARKET_OWNER_TYPES = ['KOMUNITAS', 'ANGGOTA'] as const;
export const MARKET_PRODUCT_STATUSES = ['DRAFT', 'ACTIVE', 'INACTIVE'] as const;
export const MAX_PRICE = 100_000_000;
export const MAX_STOCK = 1_000_000;

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Hanya Pengurus komunitas yang membuat produk. Field lain dari body (id, komunitasId, status internal) dibuang oleh ValidationPipe (whitelist). */
export class CreateProductDto {
  @Transform(trim)
  @IsString()
  @MinLength(2, { message: 'Nama produk minimal 2 karakter' })
  @MaxLength(120)
  @TanpaTandaKurung()
  name!: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsIn(MARKET_CATEGORIES)
  category!: (typeof MARKET_CATEGORIES)[number];

  /** Satuan jual, teks bebas (mis. "kg", "botol"); jumlah pesanan selalu bilangan bulat per satuan ini. */
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Satuan wajib diisi' })
  @MaxLength(20)
  unit!: string;

  /** Rupiah bulat per satuan. */
  @IsInt({ message: 'Harga harus berupa bilangan bulat rupiah' })
  @Min(1, { message: 'Harga harus lebih dari Rp 0' })
  @Max(MAX_PRICE, { message: 'Harga terlalu besar' })
  price!: number;

  /** Stok awal; setelahnya hanya lewat penyesuaian atomik. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_STOCK)
  stock?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  photoUrl?: string;

  /** Penanda "Dari olahan" (dibuat dari hasil pengolahan sampah komunitas). Bawaan false. */
  @IsOptional()
  @IsBoolean()
  fromProcessing?: boolean;

  /** Saat dibuat: DRAFT (belum disetujui, tersembunyi) atau ACTIVE (disetujui). */
  @IsOptional()
  @IsIn(['DRAFT', 'ACTIVE'])
  status?: 'DRAFT' | 'ACTIVE';

  @IsOptional()
  @IsIn(MARKET_OWNER_TYPES)
  ownerType?: (typeof MARKET_OWNER_TYPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(40)
  ownerMembershipId?: string;
}

/** Stok TIDAK ada di sini (hanya lewat `AdjustStockDto`); `komunitasId` juga tidak bisa diubah. */
export class UpdateProductDto {
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  @TanpaTandaKurung()
  name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  description?: string;

  @IsOptional()
  @IsIn(MARKET_CATEGORIES)
  category?: (typeof MARKET_CATEGORIES)[number];

  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  unit?: string;

  @IsOptional()
  @IsInt({ message: 'Harga harus berupa bilangan bulat rupiah' })
  @Min(1, { message: 'Harga harus lebih dari Rp 0' })
  @Max(MAX_PRICE, { message: 'Harga terlalu besar' })
  price?: number;

  /** Penanda "Dari olahan" (dibuat dari hasil pengolahan sampah komunitas). */
  @IsOptional()
  @IsBoolean()
  fromProcessing?: boolean;

  /** String kosong melepas foto. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  photoUrl?: string;

  @IsOptional()
  @IsIn(MARKET_PRODUCT_STATUSES)
  status?: (typeof MARKET_PRODUCT_STATUSES)[number];

  @IsOptional()
  @IsIn(MARKET_OWNER_TYPES)
  ownerType?: (typeof MARKET_OWNER_TYPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(40)
  ownerMembershipId?: string;
}

/** Pengurus tahap 7: buat satu produk dari beberapa catatan olahan berjenis sama. Nama, satuan, dan kategori punya bawaan dari catatan. */
/** Satu catatan olahan dan berapa kg-nya dipakai produk ini (sisa kg, tahap 6-7). */
export class ProcessingUsageItemDto {
  @IsString()
  @IsNotEmpty({ message: 'Catatan olahan wajib dipilih' })
  @MaxLength(40)
  recordId!: string;

  @Type(() => Number)
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 }, { message: 'Jumlah kg maksimal 2 angka desimal' })
  @Min(0.01, { message: 'Jumlah kg yang dipakai harus lebih dari 0' })
  @Max(100000)
  usedKg!: number;
}

export class CreateProductFromProcessingDto {
  /** Lama (kompatibel): pakai SELURUH sisa tiap catatan. Salah satu dari `recordIds` atau `items` wajib. */
  @ValidateIf((o: CreateProductFromProcessingDto) => o.items === undefined)
  @IsArray({ message: 'Pilih minimal satu catatan olahan' })
  @ArrayMinSize(1, { message: 'Pilih minimal satu catatan olahan' })
  @ArrayMaxSize(50, { message: 'Maksimal 50 catatan olahan sekali digabung' })
  @ArrayUnique({ message: 'Catatan olahan tidak boleh dipilih dua kali' })
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  recordIds?: string[];

  /** Baru: tiap catatan dengan jumlah kg yang dipakai (boleh sebagian). Bila ada, `recordIds` diabaikan. */
  @IsOptional()
  @IsArray({ message: 'Pilih minimal satu catatan olahan' })
  @ArrayMinSize(1, { message: 'Pilih minimal satu catatan olahan' })
  @ArrayMaxSize(50, { message: 'Maksimal 50 catatan olahan sekali digabung' })
  @ValidateNested({ each: true })
  @Type(() => ProcessingUsageItemDto)
  items?: ProcessingUsageItemDto[];

  /** Bawaan: nama jenis olahan. */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @MinLength(2, { message: 'Nama produk minimal 2 karakter' })
  @MaxLength(120)
  @TanpaTandaKurung()
  name?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(1000)
  description?: string;

  /** Bawaan: OLAHAN. */
  @IsOptional()
  @IsIn(MARKET_CATEGORIES)
  category?: (typeof MARKET_CATEGORIES)[number];

  /** Bawaan: "kg" (catatan olahan dicatat dalam kg). */
  @IsOptional()
  @Transform(trim)
  @IsString()
  @IsNotEmpty({ message: 'Satuan wajib diisi' })
  @MaxLength(20)
  unit?: string;

  @IsInt({ message: 'Harga harus berupa bilangan bulat rupiah' })
  @Min(1, { message: 'Harga harus lebih dari Rp 0' })
  @Max(MAX_PRICE, { message: 'Harga terlalu besar' })
  price!: number;

  /** Stok awal (bilangan bulat per satuan); bawaan 0 karena satuan jual bisa berbeda dari kg. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_STOCK)
  stock?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  photoUrl?: string;

  @IsOptional()
  @IsIn(['DRAFT', 'ACTIVE'])
  status?: 'DRAFT' | 'ACTIVE';

  @IsOptional()
  @IsIn(MARKET_OWNER_TYPES)
  ownerType?: (typeof MARKET_OWNER_TYPES)[number];

  @IsOptional()
  @IsString()
  @MaxLength(40)
  ownerMembershipId?: string;
}

export class AdjustStockDto {
  /** Selisih stok (positif menambah, negatif mengurangi), bilangan bulat tidak nol; diterapkan atomik di database. */
  @IsInt()
  @Min(-MAX_STOCK)
  @Max(MAX_STOCK)
  delta!: number;
}
