import { IsString } from 'class-validator';

export class RedeemRewardDto {
  @IsString()
  membershipId!: string;
}
