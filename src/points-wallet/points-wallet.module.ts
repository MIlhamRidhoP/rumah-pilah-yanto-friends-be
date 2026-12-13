import { Module } from '@nestjs/common';
import { PointsWalletController } from './points-wallet.controller';
import { PointsWalletService } from './points-wallet.service';

@Module({
  controllers: [PointsWalletController],
  providers: [PointsWalletService],
  exports: [PointsWalletService]
})
export class PointsWalletModule {}
