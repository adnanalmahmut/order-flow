import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog/catalog.module.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { CartController } from './cart.controller.js';
import { CartFacade } from './cart.facade.js';
import { CartRepository } from './cart.repository.js';
import { CartService } from './cart.service.js';

@Module({
  imports: [CatalogModule, InventoryModule],
  providers: [CartService, CartRepository, CartFacade],
  controllers: [CartController],
  exports: [CartFacade],
})
export class CartModule {}
