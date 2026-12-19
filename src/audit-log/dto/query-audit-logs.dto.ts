import { Transform, Type } from 'class-transformer';
import { QueryTanggalWaktu } from '../../common/query-validasi';
import { IsArray, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

/** `action` boleh diulang (?action=A&action=B) atau dipisah koma (?action=A,B). */
const toList = ({ value }: { value: unknown }): string[] | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = Array.isArray(value) ? value : [value];
  const list = raw
    .flatMap((v) => String(v).split(','))
    .map((v) => v.trim())
    .filter(Boolean);
  return list.length ? list : undefined;
};

export class QueryAuditLogsDto {
  @IsOptional()
  @Transform(toList)
  @IsArray()
  @IsString({ each: true })
  @MaxLength(100, { each: true })
  action?: string[];

  @IsOptional()
  @IsString()
  entityType?: string;

  @IsOptional()
  @IsString()
  entityId?: string;

  @IsOptional()
  @IsString()
  actorId?: string;

  /** Komunitas konteks entri (AuditLog.komunitasId). Admin Wilayah: wajib sewilayah, bila tidak 403. */
  @IsOptional()
  @IsString()
  komunitasId?: string;

  /** ISO 8601. Tanggal saja (YYYY-MM-DD) berarti awal hari UTC. */
  @QueryTanggalWaktu('dateFrom harus berformat tanggal ISO 8601')
  dateFrom?: string;

  /** ISO 8601. Tanggal saja (YYYY-MM-DD) berarti akhir hari UTC (inklusif). */
  @QueryTanggalWaktu('dateTo harus berformat tanggal ISO 8601')
  dateTo?: string;

  /** Nama atau email pelaku. */
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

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
  @Max(100, { message: 'Ukuran halaman maksimal 100' })
  pageSize?: number;
}
