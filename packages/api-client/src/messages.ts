import { ApiProblem } from './problem';

// English messages for problem codes users can act on. Anything else falls
// back to the API's own detail (never shown for 5xx responses).
const MESSAGES: Record<string, string> = {
  INVALID_EMAIL_OR_PASSWORD: 'The email or password is incorrect.',
  EMAIL_NOT_VERIFIED:
    'Verify your email address before signing in. We sent you a new link.',
  USER_ALREADY_EXISTS:
    'An account with this email already exists. Sign in instead.',
  USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL:
    'An account with this email already exists. Sign in instead.',
  PASSWORD_TOO_SHORT: 'Use at least 8 characters for your password.',
  PASSWORD_TOO_LONG: 'Use at most 128 characters for your password.',
  INVALID_TOKEN: 'This link is invalid or has expired. Request a new one.',
  INVALID_PASSWORD: 'The current password is incorrect.',
  BANNED_USER: 'This account has been suspended. Contact support.',
  TOO_MANY_REQUESTS: 'Too many attempts. Wait a moment and try again.',
  UNAUTHORIZED: 'Your session has ended. Sign in again.',
  FORBIDDEN: 'You do not have access to this.',
  GLOBAL_FORBIDDEN: 'You do not have access to this.',
  ORGANIZATION_FORBIDDEN: 'You do not have access to this organization.',
  NETWORK_ERROR:
    'Could not reach the server. Check your connection and try again.',
  UPSTREAM_UNAVAILABLE:
    'The service is temporarily unavailable. Try again shortly.',
  CHECKOUT_QUOTE_CHANGED:
    'Prices or availability changed. Review your order before paying.',
  CHECKOUT_EMPTY_CART: 'Your cart is empty.',
  CHECKOUT_INSUFFICIENT_STOCK: 'Some items no longer have enough stock.',
  CHECKOUT_PRODUCT_UNAVAILABLE: 'Some items are no longer available.',
  CHECKOUT_IDEMPOTENCY_CONFLICT:
    'This checkout attempt conflicts with an earlier one. Review your order and try again.',
  CHECKOUT_EXPIRED: 'This checkout expired and its items were released.',
  PAYMENT_PROVIDER_UNAVAILABLE: 'Online payment is not available right now.',
  CART_ITEM_LIMIT: 'Your cart has reached its item limit.',
  CART_PRODUCT_UNAVAILABLE: 'This product is not available right now.',
  // Raised for a decrease below the units reserved for open checkouts and for
  // an increase past the supported maximum; the message covers both.
  INVENTORY_ADJUSTMENT_CONFLICT:
    'Stock cannot go below the units reserved for open orders or above the supported maximum. Check the quantity and try again.',
  STORE_STATE_CONFLICT: 'The store changed state. Refresh and try again.',
  MERCHANT_APPLICATION_ALREADY_PENDING:
    'You already have an application under review.',
  MERCHANT_ALREADY_EXISTS: 'You already run a store.',
  EMAIL_VERIFICATION_REQUIRED: 'Verify your email address first.',
};

/** A user-facing English sentence for any thrown value. */
export function describeError(error: unknown): string {
  if (error instanceof ApiProblem) {
    if (error.status === 429) return MESSAGES.TOO_MANY_REQUESTS!;
    return (
      MESSAGES[error.code] ??
      (error.isServerError
        ? 'Something went wrong on our side. Try again shortly.'
        : error.detail)
    );
  }
  return 'Something went wrong. Try again.';
}

export function isProblem(error: unknown, code: string): error is ApiProblem {
  return error instanceof ApiProblem && error.code === code;
}

/** The API request id behind a failure, for support references. */
export function requestIdOf(error: unknown): string | undefined {
  return error instanceof ApiProblem ? error.requestId : undefined;
}

/**
 * Field-level validation errors from a VALIDATION_ERROR problem, for showing
 * next to form fields (`path` is dot-joined, as in the API).
 */
export function fieldErrorsOf(
  error: unknown,
): Array<{ path: string; message: string }> {
  return error instanceof ApiProblem && error.code === 'VALIDATION_ERROR'
    ? error.errors.map(({ path, message }) => ({ path, message }))
    : [];
}
