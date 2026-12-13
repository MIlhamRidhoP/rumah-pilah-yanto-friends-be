import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { WasteTransactionsModule } from '../waste-transactions/waste-transactions.module';
import { CorrectionRequestsController } from './correction-requests.controller';
import { CorrectionRequestsService } from './correction-requests.service';

@Module({
  imports: [WasteTransactionsModule, NotificationsModule],
  controllers: [CorrectionRequestsController],
  providers: [CorrectionRequestsService]
})
export class CorrectionRequestsModule {}
