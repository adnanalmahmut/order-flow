import { ApiException } from '../../common/exceptions/api.exception.js';
const reasons = {
  CART_PRODUCT_NOT_FOUND: [404, 'Product not found.'],
  CART_PRODUCT_UNAVAILABLE: [
    409,
    'This product is unavailable in the requested quantity.',
  ],
  CART_ITEM_LIMIT: [409, 'Cart already contains 100 distinct products.'],
} as const;
export class CartException extends ApiException {
  constructor(code: keyof typeof reasons) {
    const [statusCode, message] = reasons[code];
    super({ code, statusCode, error: message, message });
  }
}
