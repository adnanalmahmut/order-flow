import { Module } from '@nestjs/common';
import { StoresModule } from '../stores/stores.module.js';
import {
  PublicCatalogController,
  CategoryAdminController,
  MerchantCatalogController,
} from './catalog.controller.js';
import { CatalogService } from './catalog.service.js';
import { CatalogFacade } from './catalog.facade.js';
import { CatalogRepository } from './catalog.repository.js';
@Module({
  imports: [StoresModule],
  controllers: [
    PublicCatalogController,
    CategoryAdminController,
    MerchantCatalogController,
  ],
  providers: [CatalogService, CatalogRepository, CatalogFacade],
  exports: [CatalogFacade],
})
export class CatalogModule {}
