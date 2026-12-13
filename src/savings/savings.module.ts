import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { SavingsController } from './savings.controller';
import { SavingsService } from './savings.service';

// Tidak mengimpor WasteTransactionsModule: arah ketergantungan hanya WasteTransactionsService -> SavingsService (K1, Task 4c).
@Module({
  imports: [NotificationsModule],
  controllers: [SavingsController],
  providers: [SavingsService],
  exports: [SavingsService]
})
export class SavingsModule {}
