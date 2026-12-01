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
  exports: [OrdersFacade, OrdersService],
})
export class OrdersCoreModule {}

@Module({
  imports: [OrdersCoreModule],
  controllers: [
    CustomerCheckoutsController,
    MerchantOrdersController,
    AdminCheckoutsController,
  ],
  exports: [OrdersCoreModule],
})
export class OrdersModule {}
