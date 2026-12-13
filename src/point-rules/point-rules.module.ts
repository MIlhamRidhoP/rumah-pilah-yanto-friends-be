import { Module } from '@nestjs/common';
import { PointRulesController } from './point-rules.controller';
import { PointRulesService } from './point-rules.service';

@Module({
  controllers: [PointRulesController],
  providers: [PointRulesService],
  exports: [PointRulesService]
})
export class PointRulesModule {}
