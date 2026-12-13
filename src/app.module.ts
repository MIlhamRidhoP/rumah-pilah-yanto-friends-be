import { Module } from '@nestjs/common';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { ScheduleModule } from '@nestjs/schedule';
import { AdminModule } from './admin/admin.module';
import { AdminActionQueueModule } from './admin-action-queue/admin-action-queue.module';
import { AuditLogModule } from './audit-log/audit-log.module';
import { AuthModule } from './auth/auth.module';
import { CommunityFeedModule } from './community-feed/community-feed.module';
import { ConfigModule } from './config/config.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { EventsModule } from './events/events.module';
import { CashSettlementsModule } from './cash-settlements/cash-settlements.module';
import { SavingsModule } from './savings/savings.module';
import { PointRulesModule } from './point-rules/point-rules.module';
import { ExchangeRatesModule } from './exchange-rates/exchange-rates.module';
import { KnowledgeHubModule } from './knowledge-hub/knowledge-hub.module';
import { KomunitasModule } from './komunitas/komunitas.module';
import { LeaderboardModule } from './leaderboard/leaderboard.module';
import { MarketModule } from './market/market.module';
import { MediaModule } from './media/media.module';
import { ModerationModule } from './moderation/moderation.module';
import { NotificationsModule } from './notifications/notifications.module';
import { PointsWalletModule } from './points-wallet/points-wallet.module';
import { PrismaModule } from './prisma/prisma.module';
import { QrModule } from './qr/qr.module';
import { ReportsModule } from './reports/reports.module';
import { RewardsModule } from './rewards/rewards.module';
import { UsersModule } from './users/users.module';
import { WasteCatalogModule } from './waste-catalog/waste-catalog.module';
import { ProcessingModule } from './processing/processing.module';
import { SalesModule } from './sales/sales.module';
import { WasteTransactionsModule } from './waste-transactions/waste-transactions.module';
import { CorrectionRequestsModule } from './correction-requests/correction-requests.module';

@Module({
  imports: [
    ConfigModule,
    EventEmitterModule.forRoot(),
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    AuditLogModule,
    AdminActionQueueModule,
    AdminModule,
    UsersModule,
    KomunitasModule,
    WasteCatalogModule,
    ProcessingModule,
    SalesModule,
    WasteTransactionsModule,
    CorrectionRequestsModule,
    PointsWalletModule,
    RewardsModule,
    QrModule,
    CommunityFeedModule,
    ModerationModule,
    KnowledgeHubModule,
    EventsModule,
    NotificationsModule,
    MediaModule,
    ReportsModule,
    DashboardModule,
    LeaderboardModule,
    MarketModule,
    ExchangeRatesModule,
    PointRulesModule,
    CashSettlementsModule,
    SavingsModule
  ]
})
export class AppModule {}
