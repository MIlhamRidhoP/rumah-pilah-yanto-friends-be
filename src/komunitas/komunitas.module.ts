import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { authThrottlerModule } from '../auth/auth-throttle';
import { MediaModule } from '../media/media.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PointsWalletModule } from '../points-wallet/points-wallet.module';
import { SavingsModule } from '../savings/savings.module';
import { WasteCatalogModule } from '../waste-catalog/waste-catalog.module';
import { AnomaliService } from './anomali.service';
import { AntreanService } from './antrean.service';
import { KomunitasController } from './komunitas.controller';
import { KomunitasService } from './komunitas.service';
import { MonitoringService } from './monitoring.service';
import { PetugasStatsService } from './petugas-stats.service';
import { RekapService } from './rekap.service';
import { WeighSessionsService } from './weigh-sessions.service';

@Module({
  imports: [authThrottlerModule(), AuthModule, MediaModule, NotificationsModule, PointsWalletModule, SavingsModule, WasteCatalogModule],
  controllers: [KomunitasController],
  providers: [AnomaliService, MonitoringService, AntreanService, KomunitasService, WeighSessionsService, RekapService, PetugasStatsService],
  exports: [KomunitasService, WeighSessionsService]
})
export class KomunitasModule {}
