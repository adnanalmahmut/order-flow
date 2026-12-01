import { Module } from '@nestjs/common';
import { CartModule } from '../cart/cart.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { InventoryModule } from '../inventory/inventory.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { StoresModule } from '../stores/stores.module.js';
import { CheckoutExpirationService } from './checkout-expiration.service.js';
import {
  CheckoutActionsController,
  CheckoutQuoteController,
} from './checkout.controller.js';
import { CheckoutFacade } from './checkout.facade.js';
import { CheckoutRepository } from './checkout.repository.js';
import { CheckoutService } from './checkout.service.js';

@Module({
  imports: [
    CartModule,
    StoresModule,
    CatalogModule,
    InventoryModule,
    OrdersModule,
  ],
  providers: [
    CheckoutRepository,
    CheckoutService,
    CheckoutExpirationService,
    CheckoutFacade,
  ],
  controllers: [CheckoutQuoteController, CheckoutActionsController],
  exports: [CheckoutFacade],
})
export class CheckoutModule {}
