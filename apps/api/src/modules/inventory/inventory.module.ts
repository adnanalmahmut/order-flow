import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog/catalog.module.js';
import { InventoryService } from './inventory.service.js';
import { InventoryFacade } from './inventory.facade.js';
import { InventoryController } from './inventory.controller.js';
import { InventoryRepository } from './inventory.repository.js';
@Module({
  imports: [CatalogModule],
  controllers: [InventoryController],
  providers: [InventoryService, InventoryRepository, InventoryFacade],
  exports: [InventoryFacade],
})
export class InventoryModule {}
