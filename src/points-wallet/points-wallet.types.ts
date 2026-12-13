export interface PointsEarnEvent {
  membershipId: string;
  points: number;
  description: string;
  transactionId?: string | null;
}
