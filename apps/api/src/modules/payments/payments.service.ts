import { Injectable } from '@nestjs/common';
import type { z } from 'zod';
import { PaymentsRepository } from './payments.repository.js';
import type { paymentListQuerySchema } from './payments.schemas.js';

type PaymentQuery = z.infer<typeof paymentListQuerySchema>;

@Injectable()
export class PaymentsService {
  constructor(private readonly repository: PaymentsRepository) {}

  readCustomerPaymentByCheckout(customerUserId: string, checkoutId: string) {
    return this.repository.readCustomerPaymentByCheckout(
      customerUserId,
      checkoutId,
    );
  }

  listAdminPayments(query: PaymentQuery) {
    return this.repository.listAdminPayments(query);
  }

  readAdminPaymentById(paymentId: string) {
    return this.repository.readAdminPaymentById(paymentId);
  }
}
