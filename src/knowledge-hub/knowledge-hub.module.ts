import { Module } from '@nestjs/common';
import { MediaModule } from '../media/media.module';
import { WasteCatalogModule } from '../waste-catalog/waste-catalog.module';
import { KnowledgeHubAdminController, KnowledgeHubController } from './knowledge-hub.controller';
import { KnowledgeHubService } from './knowledge-hub.service';
import { KnowledgePublicController } from './knowledge-public.controller';
import { publicThrottlerModule } from './public-throttle';

@Module({
  imports: [MediaModule, WasteCatalogModule, publicThrottlerModule()],
  controllers: [KnowledgeHubController, KnowledgeHubAdminController, KnowledgePublicController],
  providers: [KnowledgeHubService]
})
export class KnowledgeHubModule {}
