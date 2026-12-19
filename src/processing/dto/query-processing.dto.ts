import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from 'class-validator';

export class QueryProcessingTypesDto {
  /** `?active=true` hanya jenis aktif; `?active=false` hanya nonaktif; kosong = semua. */
  @IsOptional()
  @Transform(({ value }) => (value === 'true' || value === true ? true : value === 'false' || value === false ? false : value))
  @IsBoolean({ message: 'active harus true atau false' })
  active?: boolean;
}

export class QueryProcessingRecordsDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from harus berformat YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to harus berformat YYYY-MM-DD' })
  to?: string;

  @IsOptional()
  @IsString()
  typeId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'page harus bilangan bulat' })
  @Min(1)
  @Max(100000)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'pageSize harus bilangan bulat' })
  @Min(1)
  @Max(100, { message: 'pageSize maksimal 100' })
  pageSize?: number;
}

export class QueryProcessingSummaryDto {
  @IsOptional()
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'month harus berformat YYYY-MM' })
  month?: string;

  /** Rincian deret grafik: `hari` (per tanggal dalam bulan, bawaan), `minggu` (per minggu Senin-Minggu, dipotong batas bulan), `bulan` (12 bulan berakhir di `month`). */
  @IsOptional()
  @IsIn(['hari', 'minggu', 'bulan'], { message: 'granularity harus hari, minggu, atau bulan' })
  granularity?: 'hari' | 'minggu' | 'bulan';
}
