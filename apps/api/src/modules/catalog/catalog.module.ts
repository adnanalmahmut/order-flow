import { Module } from '@nestjs/common';
import { StoresCoreModule } from '../stores/stores.module.js';
import {
  CategoryAdminController,
  MerchantCatalogController,
  PublicCatalogController,
} from './catalog.controller.js';
import { CatalogFacade } from './catalog.facade.js';
import { CatalogRepository } from './catalog.repository.js';
import { CatalogService } from './catalog.service.js';

@Module({
  imports: [StoresCoreModule],
  providers: [CatalogService, CatalogRepository, CatalogFacade],
  exports: [CatalogFacade, CatalogService],
})
export class CatalogCoreModule {}

@Module({
  imports: [CatalogCoreModule],
  controllers: [
    PublicCatalogController,
    CategoryAdminController,
    MerchantCatalogController,
  ],
  exports: [CatalogCoreModule],
})
export class CatalogModule {}
