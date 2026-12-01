import { Module } from '@nestjs/common';
import { CartCoreModule } from '../cart/cart.module.js';
import { CatalogCoreModule } from '../catalog/catalog.module.js';
import { InventoryCoreModule } from '../inventory/inventory.module.js';
import { MessagingModule } from '../messaging/messaging.module.js';
import { OrdersCoreModule } from '../orders/orders.module.js';
import { StoresCoreModule } from '../stores/stores.module.js';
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
    CartCoreModule,
    StoresCoreModule,
    CatalogCoreModule,
    InventoryCoreModule,
    OrdersCoreModule,
    MessagingModule,
  ],
  providers: [
    CheckoutRepository,
    CheckoutService,
    CheckoutExpirationService,
    CheckoutFacade,
  ],
  exports: [CheckoutFacade, CheckoutService, CheckoutExpirationService],
})
export class CheckoutCoreModule {}

@Module({
  imports: [CheckoutCoreModule],
  controllers: [CheckoutQuoteController, CheckoutActionsController],
  exports: [CheckoutCoreModule],
})
export class CheckoutModule {}
