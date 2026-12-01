import { describe, expect, it } from 'vitest';
import type { ApiException } from '../../common/exceptions/api.exception.js';
import { ValidationException } from '../../common/validation/validation.exception.js';
import { AuthorizationFailedException } from '../../infrastructure/authorization/exceptions/authorization-failed.exception.js';
import { GlobalForbiddenException } from '../../infrastructure/authorization/exceptions/global-forbidden.exception.js';
import { OrganizationForbiddenException } from '../../infrastructure/authorization/exceptions/organization-forbidden.exception.js';
import { OrganizationScopeInvalidException } from '../../infrastructure/authorization/exceptions/organization-scope-invalid.exception.js';
import { CheckoutException } from '../checkout/checkout.exception.js';
import { InventoryException } from '../inventory/inventory.exception.js';
import { OrdersException } from '../orders/orders.exception.js';
import { PaymentsException } from '../payments/payments.exception.js';
import { KNOWN_PROBLEMS } from './problem-registry.js';

function getCode(exception: ApiException): string {
  const payload = exception.getResponse() as { code: string };
  return payload.code;
}

describe('KNOWN_PROBLEMS registry alignment', () => {
  it.each<[string, ApiException]>([
    ['validation-error', new ValidationException([])],
    ['global-forbidden', new GlobalForbiddenException()],
    ['organization-forbidden', new OrganizationForbiddenException()],
    ['organization-scope-invalid', new OrganizationScopeInvalidException()],
    ['checkout-not-found', new OrdersException('CHECKOUT_NOT_FOUND')],
    ['order-not-found', new OrdersException('ORDER_NOT_FOUND')],
    [
      'order-invalid-transition',
      new OrdersException('ORDER_INVALID_TRANSITION'),
    ],
    [
      'inventory-insufficient-stock',
      new InventoryException('INVENTORY_INSUFFICIENT_STOCK'),
    ],
    [
      'inventory-reservation-conflict',
      new InventoryException('INVENTORY_RESERVATION_CONFLICT'),
    ],
    ['checkout-empty-cart', new CheckoutException('CHECKOUT_EMPTY_CART')],
    ['checkout-quote-changed', new CheckoutException('CHECKOUT_QUOTE_CHANGED')],
    [
      'checkout-product-unavailable',
      new CheckoutException('CHECKOUT_PRODUCT_UNAVAILABLE'),
    ],
    [
      'checkout-insufficient-stock',
      new CheckoutException('CHECKOUT_INSUFFICIENT_STOCK'),
    ],
    [
      'checkout-idempotency-conflict',
      new CheckoutException('CHECKOUT_IDEMPOTENCY_CONFLICT'),
    ],
    ['checkout-invalid-state', new CheckoutException('CHECKOUT_INVALID_STATE')],
    ['checkout-expired', new CheckoutException('CHECKOUT_EXPIRED')],
    [
      'checkout-customer-ineligible',
      new CheckoutException('CHECKOUT_CUSTOMER_INELIGIBLE'),
    ],
    ['payment-not-found', new PaymentsException('PAYMENT_NOT_FOUND')],
    [
      'payment-customer-ineligible',
      new PaymentsException('PAYMENT_CUSTOMER_INELIGIBLE'),
    ],
    [
      'payment-checkout-not-payable',
      new PaymentsException('PAYMENT_CHECKOUT_NOT_PAYABLE'),
    ],
    [
      'payment-amount-unsupported',
      new PaymentsException('PAYMENT_AMOUNT_UNSUPPORTED'),
    ],
    [
      'payment-provider-unavailable',
      new PaymentsException('PAYMENT_PROVIDER_UNAVAILABLE'),
    ],
    [
      'payment-provider-conflict',
      new PaymentsException('PAYMENT_PROVIDER_CONFLICT'),
    ],
    [
      'payment-reconciliation-required',
      new PaymentsException('PAYMENT_RECONCILIATION_REQUIRED'),
    ],
    ['payment-invalid-state', new PaymentsException('PAYMENT_INVALID_STATE')],
    [
      'payment-amount-mismatch',
      new PaymentsException('PAYMENT_AMOUNT_MISMATCH'),
    ],
    [
      'payment-webhook-signature-invalid',
      new PaymentsException('PAYMENT_WEBHOOK_SIGNATURE_INVALID'),
    ],
    [
      'payment-refund-conflict',
      new PaymentsException('PAYMENT_REFUND_CONFLICT'),
    ],
  ])(
    'matches status and code for registered problem "%s"',
    (slug, exception) => {
      const entry = KNOWN_PROBLEMS[slug];
      expect(entry).toBeDefined();
      expect(entry!.status).toBe(exception.getStatus());
      expect(entry!.exampleResponse.status).toBe(exception.getStatus());
      expect(entry!.exampleResponse.code).toBe(getCode(exception));
    },
  );

  it('documents authorization-failed with its real 500 fail-closed status', () => {
    const exception = new AuthorizationFailedException('unknown_role');
    const entry = KNOWN_PROBLEMS['authorization-failed'];

    expect(entry).toBeDefined();
    expect(entry!.status).toBe(exception.getStatus());
    expect(entry!.status).toBe(500);
    expect(entry!.exampleResponse.status).toBe(500);
    expect(entry!.exampleResponse.code).toBe('INTERNAL_SERVER_ERROR');
  });
});
