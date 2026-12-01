import { Module } from '@nestjs/common';
import {
  AdminCheckoutsController,
  CustomerCheckoutsController,
  MerchantOrdersController,
} from './orders.controller.js';
import { OrdersFacade } from './orders.facade.js';
import { OrdersRepository } from './orders.repository.js';
import { OrdersService } from './orders.service.js';

@Module({
  providers: [OrdersRepository, OrdersService, OrdersFacade],
  controllers: [
    CustomerCheckoutsController,
    MerchantOrdersController,
    AdminCheckoutsController,
  ],
  exports: [OrdersFacade],
})
export class OrdersModule {}
