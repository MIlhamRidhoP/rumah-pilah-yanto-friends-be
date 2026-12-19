import { IsBoolean, IsDateString, IsIn, IsInt, IsNotEmpty, IsOptional, IsString, IsUrl, Max, MaxLength, Min } from 'class-validator';
import { RewardCategory, RewardFulfillmentMethod } from '@green-community/database';
import { INT4_MAX, Trim, TanpaTandaKurung } from '../../common/validation';

export class UpdateRewardDto {
  @IsOptional()
  @Trim()
  @IsString()
  @IsNotEmpty({ message: 'Nama hadiah wajib diisi' })
  @MaxLength(120, { message: 'Nama hadiah maksimal 120 karakter' })
  @TanpaTandaKurung()
  name?: string;

  @IsOptional()
  @IsIn(Object.values(RewardCategory))
  category?: RewardCategory;

  @IsOptional()
  @IsIn(Object.values(RewardFulfillmentMethod))
  fulfillmentMethod?: RewardFulfillmentMethod;

  @IsOptional()
  @Trim()
  @IsString()
  @MaxLength(300, { message: 'Keterangan penyerahan maksimal 300 karakter' })
  fulfillmentInfo?: string | null;

  @IsOptional()
  @IsInt({ message: 'Biaya poin harus berupa bilangan bulat' })
  @Min(1, { message: 'Biaya poin minimal 1' })
  @Max(INT4_MAX, { message: 'Biaya poin terlalu besar' })
  costPoints?: number;

  @IsOptional()
  @IsInt({ message: 'Stok harus berupa bilangan bulat' })
  @Min(0, { message: 'Stok tidak boleh kurang dari 0' })
  @Max(INT4_MAX, { message: 'Stok terlalu besar' })
  stock?: number | null;

  /** C10: stok yang dilihat admin saat membuka form. Bila sama dengan `stock`, stok tidak ditulis; bila berbeda dari stok sekarang, 409. */
  @IsOptional()
  @IsInt({ message: 'Stok harus berupa bilangan bulat' })
  @Min(0, { message: 'Stok tidak boleh kurang dari 0' })
  @Max(INT4_MAX, { message: 'Stok terlalu besar' })
  stockBefore?: number | null;

  // D21: hanya alamat http/https (admin menempel URL gambar); `javascript:` dan sejenisnya ditolak.
  @IsOptional()
  @IsString()
  @MaxLength(500)
  @IsUrl(
    { protocols: ['http', 'https'], require_protocol: true, require_tld: false },
    { message: 'URL gambar harus diawali http:// atau https://' }
  )
  imageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120, { message: 'Penyedia maksimal 120 karakter' })
  provider?: string;

  @IsOptional()
  @IsDateString()
  expiresAt?: string | null;

  @IsOptional()
  @IsBoolean()
  isFeatured?: boolean;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  /** Admin A4-D1: alasan wajib 5..300 bila Admin mengubah hadiah komunitas buatan Pengurus (dicek di service). */
  @IsOptional()
  @IsString()
  @MaxLength(300, { message: 'Alasan maksimal 300 karakter' })
  reason?: string;
}
