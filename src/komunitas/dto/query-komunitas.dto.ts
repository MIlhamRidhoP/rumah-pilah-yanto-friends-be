import { QueryBoolean, QueryEnum, QueryHalaman, QueryTanggal, QueryTeks, QueryUkuran } from '../../common/query-validasi';

/** Nilai enum query; sama dengan enum Prisma/Postgres, ditulis lagi supaya DTO tidak bergantung pada paket database. */
export const VERIFICATION_STATUS_QUERY = ['PENDING', 'REVIEW', 'APPROVED', 'REJECTED'] as const;
export const KOMUNITAS_ROLE_QUERY = ['PENGURUS', 'PETUGAS', 'ANGGOTA'] as const;
export const JOIN_REQUEST_STATUS_QUERY = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export const REWARD_DISPLAY_QUERY = ['POINTS', 'RUPIAH', 'BOTH'] as const;
/** Kolom urut daftar komunitas: tiga kolom DB + empat agregat memori (Admin A2). */
export const KOMUNITAS_SORT_QUERY = [
  'name',
  'verificationStatus',
  'createdAt',
  'weightKg',
  'depositCount',
  'pendingOlderThan48h',
  'memberCount'
] as const;
export const KOMUNITAS_DELETED_SORT_QUERY = ['name', 'verificationStatus', 'deletedAt'] as const;
export const SORT_ORDER_QUERY = ['asc', 'desc'] as const;

/** GET /komunitas/:komunitasId/members */
export class ListMembersQueryDto {
  @QueryEnum(KOMUNITAS_ROLE_QUERY)
  role?: (typeof KOMUNITAS_ROLE_QUERY)[number];

  @QueryHalaman()
  page?: number;

  @QueryUkuran()
  pageSize?: number;
}

/** GET /komunitas/:komunitasId/join-requests */
export class ListJoinRequestsQueryDto {
  @QueryEnum(JOIN_REQUEST_STATUS_QUERY)
  status?: (typeof JOIN_REQUEST_STATUS_QUERY)[number];
}

/** GET /komunitas/jelajah */
export class JelajahQueryDto {
  @QueryTeks(100)
  search?: string;

  @QueryTeks(100)
  kecamatan?: string;

  @QueryHalaman()
  page?: number;

  @QueryUkuran()
  pageSize?: number;
}

/** GET /komunitas/deleted */
export class ListDeletedQueryDto {
  @QueryTeks(100)
  search?: string;

  @QueryEnum(KOMUNITAS_DELETED_SORT_QUERY)
  sortBy?: (typeof KOMUNITAS_DELETED_SORT_QUERY)[number];

  @QueryEnum(SORT_ORDER_QUERY)
  sortOrder?: (typeof SORT_ORDER_QUERY)[number];

  @QueryHalaman()
  page?: number;

  @QueryUkuran()
  pageSize?: number;
}

/** GET /komunitas (daftar publik dan konsol Admin) dan GET /komunitas/export (tanpa page/pageSize, plus format). */
export class ListKomunitasQueryDto {
  @QueryTeks(100)
  search?: string;

  @QueryEnum(VERIFICATION_STATUS_QUERY)
  verificationStatus?: (typeof VERIFICATION_STATUS_QUERY)[number];

  @QueryTeks(100)
  kecamatan?: string;

  @QueryBoolean()
  suspended?: string;

  @QueryEnum(KOMUNITAS_SORT_QUERY)
  sortBy?: string;

  @QueryEnum(SORT_ORDER_QUERY)
  sortOrder?: string;

  @QueryHalaman()
  page?: number;

  @QueryUkuran()
  pageSize?: number;

  // Admin A2 (hanya berlaku untuk admin global): periode agregat, mode hadiah, filter perhatian.
  @QueryTanggal()
  dateFrom?: string;

  @QueryTanggal()
  dateTo?: string;

  @QueryEnum(REWARD_DISPLAY_QUERY)
  rewardDisplay?: string;

  @QueryBoolean()
  attention?: string;
}

export class ExportKomunitasQueryDto extends ListKomunitasQueryDto {
  @QueryTeks(10)
  format?: string;
}
