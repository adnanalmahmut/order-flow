import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import type { orderListQuerySchema } from './orders.schemas.js';
import { OrdersRepository } from './orders.repository.js';

type OrderQuery = z.infer<typeof orderListQuerySchema>;

@Injectable()
export class OrdersService {
  constructor(private readonly repository: OrdersRepository) {}

  listCustomerCheckouts(customerUserId: string, query: OrderQuery) {
    return this.repository.listCustomerCheckouts(customerUserId, query);
  }

  readCustomerCheckout(customerUserId: string, checkoutId: string) {
    return this.repository.readCustomerCheckout(customerUserId, checkoutId);
  }

  listMerchantOrders(organizationId: string, query: OrderQuery) {
    return this.repository.listMerchantOrders(organizationId, query);
  }

  readMerchantOrder(organizationId: string, orderId: string) {
    return this.repository.readMerchantOrder(organizationId, orderId);
  }

  listAdminCheckouts(query: OrderQuery) {
    return this.repository.listAdminCheckouts(query);
  }

  readAdminCheckout(checkoutId: string) {
    return this.repository.readAdminCheckout(checkoutId);
  }
}
