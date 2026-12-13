import { Module } from '@nestjs/common';
import { PointsWalletModule } from '../points-wallet/points-wallet.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { RewardsController } from './rewards.controller';
import { RewardsService } from './rewards.service';

@Module({
  imports: [PointsWalletModule, NotificationsModule],
  controllers: [RewardsController],
  providers: [RewardsService]
})
export class RewardsModule {}
