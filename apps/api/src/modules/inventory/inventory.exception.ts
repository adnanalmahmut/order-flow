import { ApiException } from '../../common/exceptions/api.exception.js';

export type InventoryErrorCode =
  | 'INVENTORY_ADJUSTMENT_CONFLICT'
  | 'INVENTORY_OPERATION_CONFLICT'
  | 'INVENTORY_INSUFFICIENT_STOCK'
  | 'INVENTORY_RESERVATION_CONFLICT';

const ERROR_MESSAGES: Record<InventoryErrorCode, string> = {
  INVENTORY_OPERATION_CONFLICT:
    'Operation ID already used with different input.',
  INVENTORY_ADJUSTMENT_CONFLICT:
    'Stock adjustment exceeds available quantity or supported bounds.',
  INVENTORY_INSUFFICIENT_STOCK:
    'Insufficient available inventory for one or more requested items.',
  INVENTORY_RESERVATION_CONFLICT:
    'Inventory reservation conflicts with current reservation or tenant state.',
};

export class InventoryException extends ApiException {
  constructor(code: InventoryErrorCode) {
    super({
      statusCode: 409,
      code,
      error: 'Inventory conflict',
      message: ERROR_MESSAGES[code],
    });
  }
}
