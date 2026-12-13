import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { PointRulesModule } from '../point-rules/point-rules.module';
import { EventReminderService } from './event-reminder.service';
import { EventsController } from './events.controller';
import { EventsService } from './events.service';

@Module({
  imports: [PointRulesModule, NotificationsModule],
  controllers: [EventsController],
  providers: [EventsService, EventReminderService]
})
export class EventsModule {}
