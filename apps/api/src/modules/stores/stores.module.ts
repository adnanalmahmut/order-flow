import { Module } from '@nestjs/common';
import { StoresFacade } from './stores.facade.js';
import {
  PublicStoresController,
  OrganizationStoreController,
  AdminStoresController,
} from './stores.controller.js';
import { StoresService } from './stores.service.js';
import { StoresRepository } from './stores.repository.js';
@Module({
  controllers: [
    PublicStoresController,
    OrganizationStoreController,
    AdminStoresController,
  ],
  providers: [StoresFacade, StoresService, StoresRepository],
  exports: [StoresFacade],
})
export class StoresModule {}
