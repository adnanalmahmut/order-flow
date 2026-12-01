import { ApiException } from '../../common/exceptions/api.exception.js';

export type OrdersErrorCode =
  'CHECKOUT_NOT_FOUND' | 'ORDER_NOT_FOUND' | 'ORDER_INVALID_TRANSITION';

const ERROR_DETAILS: Record<
  OrdersErrorCode,
  { statusCode: number; error: string; message: string }
> = {
  CHECKOUT_NOT_FOUND: {
    statusCode: 404,
    error: 'Checkout not found',
    message: 'Checkout not found.',
  },
  ORDER_NOT_FOUND: {
    statusCode: 404,
    error: 'Order not found',
    message: 'Order not found.',
  },
  ORDER_INVALID_TRANSITION: {
    statusCode: 409,
    error: 'Order invalid transition',
    message: 'The checkout status transition is not permitted.',
  },
};

export class OrdersException extends ApiException {
  constructor(code: OrdersErrorCode) {
    const details = ERROR_DETAILS[code];
    super({ ...details, code });
  }
}
