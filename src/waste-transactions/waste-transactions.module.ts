import { Module } from '@nestjs/common';
import { PointsWalletModule } from '../points-wallet/points-wallet.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PointRulesModule } from '../point-rules/point-rules.module';
import { SavingsModule } from '../savings/savings.module';
import { WasteCatalogModule } from '../waste-catalog/waste-catalog.module';
import { WasteTransactionsController } from './waste-transactions.controller';
import { WasteTransactionsAdminService } from './waste-transactions-admin.service';
import { WasteTransactionsRingkasanService } from './waste-transactions-ringkasan.service';
import { WasteTransactionsService } from './waste-transactions.service';

@Module({
  imports: [PointsWalletModule, NotificationsModule, PointRulesModule, SavingsModule, WasteCatalogModule],
  controllers: [WasteTransactionsController],
  providers: [WasteTransactionsService, WasteTransactionsRingkasanService, WasteTransactionsAdminService],
  exports: [WasteTransactionsService]
})
export class WasteTransactionsModule {}
