import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';

const ROLE_FILTERS = ['ADMIN', 'PENGURUS', 'PETUGAS', 'ANGGOTA'] as const;
const STATUS_FILTERS = ['ACTIVE', 'INACTIVE', 'SUSPENDED'] as const;
const SORT_FIELDS = ['name', 'status', 'createdAt'] as const;
const SORT_ORDERS = ['asc', 'desc'] as const;

export class ListUsersQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsIn(ROLE_FILTERS)
  roleFilter?: (typeof ROLE_FILTERS)[number];

  /** Hanya pengguna yang punya keanggotaan di komunitas ini (Admin Wilayah: komunitas harus sewilayah). */
  @IsOptional()
  @IsString()
  komunitasId?: string;

  @IsOptional()
  @IsIn(STATUS_FILTERS)
  status?: (typeof STATUS_FILTERS)[number];

  @IsOptional()
  @IsIn(SORT_FIELDS)
  sortBy?: (typeof SORT_FIELDS)[number];

  @IsOptional()
  @IsIn(SORT_ORDERS)
  sortOrder?: (typeof SORT_ORDERS)[number];

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  // C14: dulu tanpa batas (ekspor memakai 1.000). Ekspor kini lewat GET /users/export; pemanggil lain memakai paling banyak 100.
  @Max(100, { message: 'Ukuran halaman maksimal 100' })
  pageSize?: number;
}
