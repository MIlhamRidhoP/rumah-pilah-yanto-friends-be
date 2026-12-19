import { QueryEnum, QueryHalaman, QueryTeks, QueryUkuran } from '../../common/query-validasi';

export const CATALOG_CATEGORY_QUERY = [
  'PLASTIK',
  'KERTAS',
  'BESI',
  'LOGAM',
  'SENG_KAWAT',
  'KACA',
  'ELEKTRONIK',
  'ORGANIK',
  'LAIN'
] as const;
export const CATALOG_STATUS_QUERY = ['ACTIVE', 'PENDING', 'ARCHIVED'] as const;
export const CATALOG_SORT_QUERY = ['sku', 'name', 'category', 'currentPrice', 'updatedAt'] as const;

/** GET /waste-catalog */
export class ListCatalogQueryDto {
  @QueryTeks(64)
  komunitasId?: string;

  @QueryEnum(CATALOG_CATEGORY_QUERY)
  category?: (typeof CATALOG_CATEGORY_QUERY)[number];

  @QueryEnum(CATALOG_STATUS_QUERY)
  status?: (typeof CATALOG_STATUS_QUERY)[number];

  @QueryTeks(100)
  search?: string;

  @QueryEnum(CATALOG_SORT_QUERY)
  sortBy?: string;

  @QueryEnum(['asc', 'desc'])
  sortOrder?: string;

  @QueryHalaman()
  page?: number;

  @QueryUkuran()
  pageSize?: number;
}

/** GET /waste-catalog/:id/price-history */
export class PriceHistoryQueryDto {
  @QueryHalaman()
  page?: number;

  @QueryUkuran()
  pageSize?: number;
}
