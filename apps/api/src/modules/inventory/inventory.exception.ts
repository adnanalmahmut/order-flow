import { ApiException } from '../../common/exceptions/api.exception.js';
export class InventoryException extends ApiException {
  constructor(
    code: 'INVENTORY_ADJUSTMENT_CONFLICT' | 'INVENTORY_OPERATION_CONFLICT',
  ) {
    const message =
      code === 'INVENTORY_OPERATION_CONFLICT'
        ? 'Operation ID already used with different input.'
        : 'Stock adjustment exceeds available quantity or supported bounds.';
    super({ statusCode: 409, code, error: 'Inventory conflict', message });
  }
}
