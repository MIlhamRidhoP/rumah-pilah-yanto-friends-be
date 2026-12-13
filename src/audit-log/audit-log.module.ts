import { Module } from '@nestjs/common';
import { AuditLogController, KomunitasAuditLogController } from './audit-log.controller';
import { AuditLogService } from './audit-log.service';

@Module({
  controllers: [AuditLogController, KomunitasAuditLogController],
  providers: [AuditLogService]
})
export class AuditLogModule {}
