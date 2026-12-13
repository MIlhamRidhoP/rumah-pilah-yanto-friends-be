import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { CommunityFeedController } from './community-feed.controller';
import { CommunityFeedService } from './community-feed.service';

@Module({
  imports: [NotificationsModule],
  controllers: [CommunityFeedController],
  providers: [CommunityFeedService],
  exports: [CommunityFeedService]
})
export class CommunityFeedModule {}
