import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PointsWalletModule } from '../points-wallet/points-wallet.module';
import { WasteTransactionsModule } from '../waste-transactions/waste-transactions.module';
import { CashSettlementsController } from './cash-settlements.controller';
import { CashSettlementsService } from './cash-settlements.service';

@Module({
  imports: [WasteTransactionsModule, PointsWalletModule, NotificationsModule, MediaModule],
  controllers: [CashSettlementsController],
  providers: [CashSettlementsService]
})
export class CashSettlementsModule {}
