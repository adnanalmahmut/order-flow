import { Module } from '@nestjs/common';
import {
  AdminStoresController,
  OrganizationStoreController,
  PublicStoresController,
} from './stores.controller.js';
import { StoresFacade } from './stores.facade.js';
import { StoresRepository } from './stores.repository.js';
import { StoresService } from './stores.service.js';

@Module({
  providers: [StoresFacade, StoresService, StoresRepository],
  exports: [StoresFacade, StoresService],
})
export class StoresCoreModule {}

@Module({
  imports: [StoresCoreModule],
  controllers: [
    PublicStoresController,
    OrganizationStoreController,
    AdminStoresController,
  ],
  exports: [StoresCoreModule],
})
export class StoresModule {}
