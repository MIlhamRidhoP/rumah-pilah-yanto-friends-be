import { Module } from '@nestjs/common';
import { KomunitasModule } from '../komunitas/komunitas.module';
import { MediaModule } from '../media/media.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { MarketController } from './market.controller';
import { marketThrottlerModule } from './market-throttle';
import { MarketOrdersService } from './market-orders.service';
import { MarketProductsService } from './market-products.service';

@Module({
  imports: [MediaModule, NotificationsModule, KomunitasModule, marketThrottlerModule()],
  controllers: [MarketController],
  providers: [MarketProductsService, MarketOrdersService]
})
export class MarketModule {}
