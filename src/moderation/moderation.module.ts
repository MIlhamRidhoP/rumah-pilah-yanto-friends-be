import { Module } from '@nestjs/common';
import { CommunityFeedModule } from '../community-feed/community-feed.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ModerationController } from './moderation.controller';
import { ModerationService } from './moderation.service';

@Module({
  imports: [NotificationsModule, CommunityFeedModule],
  controllers: [ModerationController],
  providers: [ModerationService],
  exports: [ModerationService]
})
export class ModerationModule {}
