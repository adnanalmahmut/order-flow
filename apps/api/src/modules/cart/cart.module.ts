import { Module } from '@nestjs/common';
import { CatalogModule } from '../catalog/catalog.module.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { CartService } from './cart.service.js';
import { CartRepository } from './cart.repository.js';
import { CartController } from './cart.controller.js';
@Module({
  imports: [CatalogModule, InventoryModule],
  providers: [CartService, CartRepository],
  controllers: [CartController],
})
export class CartModule {}
