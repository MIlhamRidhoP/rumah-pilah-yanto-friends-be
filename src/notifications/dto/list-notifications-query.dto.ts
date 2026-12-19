import { QueryHalaman, QueryUkuran } from '../../common/query-validasi';

export class ListNotificationsQueryDto {
  @QueryHalaman()
  page?: number;

  @QueryUkuran(100)
  pageSize?: number;
}
