import { Module } from '@nestjs/common';
import { CatalogCoreModule } from '../catalog/catalog.module.js';
import { InventoryController } from './inventory.controller.js';
import { InventoryFacade } from './inventory.facade.js';
import { InventoryRepository } from './inventory.repository.js';
import { InventoryService } from './inventory.service.js';

@Module({
  imports: [CatalogCoreModule],
  providers: [InventoryService, InventoryRepository, InventoryFacade],
  exports: [InventoryFacade, InventoryService],
})
export class InventoryCoreModule {}

@Module({
  imports: [InventoryCoreModule],
  controllers: [InventoryController],
  exports: [InventoryCoreModule],
})
export class InventoryModule {}
