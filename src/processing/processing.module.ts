import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { ProcessingController } from './processing.controller';
import { ProcessingService } from './processing.service';

@Module({
  imports: [NotificationsModule],
  controllers: [ProcessingController],
  providers: [ProcessingService],
  exports: [ProcessingService]
})
export class ProcessingModule {}
