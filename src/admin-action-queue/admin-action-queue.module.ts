import { Module } from '@nestjs/common';
import { AdminActionQueueController } from './admin-action-queue.controller';
import { AdminActionQueueService } from './admin-action-queue.service';

@Module({ controllers: [AdminActionQueueController], providers: [AdminActionQueueService] })
export class AdminActionQueueModule {}
