import { Module } from '@nestjs/common';
import { WasteCatalogController } from './waste-catalog.controller';
import { WasteCatalogAdminService } from './waste-catalog-admin.service';
import { WasteCatalogService } from './waste-catalog.service';

@Module({
  controllers: [WasteCatalogController],
  providers: [WasteCatalogService, WasteCatalogAdminService],
  exports: [WasteCatalogService]
})
export class WasteCatalogModule {}
