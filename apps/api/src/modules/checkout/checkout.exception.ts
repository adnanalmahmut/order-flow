import { ApiException } from '../../common/exceptions/api.exception.js';

export type CheckoutErrorCode =
  | 'CHECKOUT_EMPTY_CART'
  | 'CHECKOUT_QUOTE_CHANGED'
  | 'CHECKOUT_PRODUCT_UNAVAILABLE'
  | 'CHECKOUT_INSUFFICIENT_STOCK'
  | 'CHECKOUT_IDEMPOTENCY_CONFLICT'
  | 'CHECKOUT_INVALID_STATE'
  | 'CHECKOUT_EXPIRED'
  | 'CHECKOUT_CUSTOMER_INELIGIBLE'
  | 'CHECKOUT_NOT_FOUND';

const ERROR_DETAILS: Record<
  CheckoutErrorCode,
  { statusCode: number; error: string; message: string }
> = {
  CHECKOUT_EMPTY_CART: {
    statusCode: 409,
    error: 'Checkout empty cart',
    message: 'The cart is empty. Add items before creating a checkout.',
  },
  CHECKOUT_QUOTE_CHANGED: {
    statusCode: 409,
    error: 'Checkout quote changed',
    message:
      'Cart contents, prices, or store metadata changed since the quote was generated. Request a fresh quote before retrying.',
  },
  CHECKOUT_PRODUCT_UNAVAILABLE: {
    statusCode: 409,
    error: 'Checkout product unavailable',
    message:
      'One or more products or stores in the cart are unavailable for sale. Refresh your quote and remove unavailable items.',
  },
  CHECKOUT_INSUFFICIENT_STOCK: {
    statusCode: 409,
    error: 'Checkout insufficient stock',
    message:
      'Insufficient stock available for one or more cart items. Refresh your quote and adjust quantities.',
  },
  CHECKOUT_IDEMPOTENCY_CONFLICT: {
    statusCode: 409,
    error: 'Checkout idempotency conflict',
    message:
      'The Idempotency-Key was already used with a different checkout request.',
  },
  CHECKOUT_INVALID_STATE: {
    statusCode: 409,
    error: 'Checkout invalid state',
    message: 'The current checkout state does not permit this operation.',
  },
  CHECKOUT_EXPIRED: {
    statusCode: 409,
    error: 'Checkout expired',
    message: 'The checkout reservation deadline has expired.',
  },
  CHECKOUT_CUSTOMER_INELIGIBLE: {
    statusCode: 403,
    error: 'Checkout customer ineligible',
    message: 'Account is not eligible to create a checkout.',
  },
  CHECKOUT_NOT_FOUND: {
    statusCode: 404,
    error: 'Checkout not found',
    message: 'Checkout not found.',
  },
};

export class CheckoutException extends ApiException {
  constructor(code: CheckoutErrorCode) {
    const details = ERROR_DETAILS[code];
    super({ ...details, code });
  }
}
