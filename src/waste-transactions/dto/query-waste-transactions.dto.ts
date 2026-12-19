import { Type } from 'class-transformer';
import { QueryTanggalWaktu } from '../../common/query-validasi';
import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { TransactionStatus, WasteFacility } from '@green-community/database';

const SORT_FIELDS = ['totalWeightKg', 'totalValue', 'status', 'createdAt', 'komunitasName'] as const;
const SORT_ORDERS = ['asc', 'desc'] as const;

export class QueryWasteTransactionsDto {
  @IsOptional()
  @IsString()
  komunitasId?: string;

  @IsOptional()
  @IsIn(Object.values(WasteFacility))
  wasteType?: WasteFacility;

  @IsOptional()
  @IsIn(Object.values(TransactionStatus))
  status?: TransactionStatus;

  @IsOptional()
  @IsString()
  anggotaMembershipId?: string;

  // Free-text search across the names shown in the "Sumber"/komunitas columns —
  // petugas name, anggota name, or komunitas name.
  @IsOptional()
  @IsString()
  search?: string;

  @QueryTanggalWaktu('dateFrom harus berformat tanggal ISO 8601')
  dateFrom?: string;

  @QueryTanggalWaktu('dateTo harus berformat tanggal ISO 8601')
  dateTo?: string;

  /** Admin A3: hanya setoran yang sudah tercatat >= N hari (umur menunggu). Biasanya dipasangkan dengan status=SUBMITTED. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(3650)
  ageMinDays?: number;

  /** Admin A3-D7: 'true' = hanya Lapor mandiri, 'false' = tanpa Lapor mandiri. */
  @IsOptional()
  @IsIn(['true', 'false'], { message: 'selfReported harus true atau false' })
  selfReported?: 'true' | 'false';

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
  // Batas wajar 500: pemanggil terbesar saat ini (Home Pengurus) meminta 300.
  @Max(500, { message: 'Ukuran halaman maksimal 500' })
  pageSize?: number;

  /** L19: alias `pageSize` (dipakai klien yang mengirim `limit`); `pageSize` menang bila keduanya ada. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(500, { message: 'Ukuran halaman maksimal 500' })
  limit?: number;
}
