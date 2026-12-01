import { Module } from '@nestjs/common';
import { CatalogCoreModule } from '../catalog/catalog.module.js';
import { InventoryCoreModule } from '../inventory/inventory.module.js';
import { CartController } from './cart.controller.js';
import { CartFacade } from './cart.facade.js';
import { CartRepository } from './cart.repository.js';
import { CartService } from './cart.service.js';

@Module({
  imports: [CatalogCoreModule, InventoryCoreModule],
  providers: [CartService, CartRepository, CartFacade],
  exports: [CartFacade, CartService],
})
export class CartCoreModule {}

@Module({
  imports: [CartCoreModule],
  controllers: [CartController],
  exports: [CartCoreModule],
})
export class CartModule {}
