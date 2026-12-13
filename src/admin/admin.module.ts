import { Module } from '@nestjs/common';
import { AdminA1Controller } from './admin-a1.controller';
import { AdminA1Service } from './admin-a1.service';
import { AdminA5Controller } from './admin-a5.controller';
import { AdminA5Service } from './admin-a5.service';
import { AdminSavedReportsService } from './admin-saved-reports.service';

@Module({
  controllers: [AdminA1Controller, AdminA5Controller],
  providers: [AdminA1Service, AdminA5Service, AdminSavedReportsService],
  exports: [AdminA5Service]
})
export class AdminModule {}
