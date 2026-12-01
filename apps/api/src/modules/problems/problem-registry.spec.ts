import { describe, expect, it } from 'vitest';
import type { ApiException } from '../../common/exceptions/api.exception.js';
import { ValidationException } from '../../common/validation/validation.exception.js';
import { AuthorizationFailedException } from '../../infrastructure/authorization/exceptions/authorization-failed.exception.js';
import { GlobalForbiddenException } from '../../infrastructure/authorization/exceptions/global-forbidden.exception.js';
import { OrganizationForbiddenException } from '../../infrastructure/authorization/exceptions/organization-forbidden.exception.js';
import { OrganizationScopeInvalidException } from '../../infrastructure/authorization/exceptions/organization-scope-invalid.exception.js';
import { InventoryException } from '../inventory/inventory.exception.js';
import { OrdersException } from '../orders/orders.exception.js';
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
  ])(
    'matches status and code for public 4xx problem "%s"',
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
