import { QueryEnum } from '../../common/query-validasi';

export const WITHDRAWAL_STATUS_QUERY = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;

/** GET /savings/komunitas/:komunitasId/withdrawal-requests */
export class ListWithdrawalRequestsQueryDto {
  @QueryEnum(WITHDRAWAL_STATUS_QUERY)
  status?: (typeof WITHDRAWAL_STATUS_QUERY)[number];
}
