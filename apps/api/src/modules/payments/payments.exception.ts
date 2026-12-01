import { ApiException } from '../../common/exceptions/api.exception.js';

export type PaymentErrorCode =
  | 'PAYMENT_NOT_FOUND'
  | 'PAYMENT_CUSTOMER_INELIGIBLE'
  | 'PAYMENT_CHECKOUT_NOT_PAYABLE'
  | 'PAYMENT_AMOUNT_UNSUPPORTED'
  | 'PAYMENT_PROVIDER_UNAVAILABLE'
  | 'PAYMENT_PROVIDER_CONFLICT'
  | 'PAYMENT_RECONCILIATION_REQUIRED'
  | 'PAYMENT_INVALID_STATE'
  | 'PAYMENT_AMOUNT_MISMATCH'
  | 'PAYMENT_WEBHOOK_SIGNATURE_INVALID'
  | 'PAYMENT_REFUND_CONFLICT';

const ERROR_DETAILS: Record<
  PaymentErrorCode,
  { statusCode: number; error: string; message: string }
> = {
  PAYMENT_NOT_FOUND: {
    statusCode: 404,
    error: 'Payment not found',
    message: 'Payment not found.',
  },
  PAYMENT_CUSTOMER_INELIGIBLE: {
    statusCode: 403,
    error: 'Payment customer ineligible',
    message: 'Account is not eligible to pay for this checkout.',
  },
  PAYMENT_CHECKOUT_NOT_PAYABLE: {
    statusCode: 409,
    error: 'Payment checkout not payable',
    message: 'The checkout is no longer payable.',
  },
  PAYMENT_AMOUNT_UNSUPPORTED: {
    statusCode: 422,
    error: 'Payment amount unsupported',
    message:
      'The checkout total is outside the supported USD card payment range.',
  },
  PAYMENT_PROVIDER_UNAVAILABLE: {
    statusCode: 503,
    error: 'Payment provider unavailable',
    message:
      'The payment provider is temporarily unavailable. Retry safely or check status later.',
  },
  PAYMENT_PROVIDER_CONFLICT: {
    statusCode: 409,
    error: 'Payment provider conflict',
    message: 'A conflicting provider payment state or reference was detected.',
  },
  PAYMENT_RECONCILIATION_REQUIRED: {
    statusCode: 409,
    error: 'Payment reconciliation required',
    message: 'Payment state is uncertain and requires reconciliation.',
  },
  PAYMENT_INVALID_STATE: {
    statusCode: 409,
    error: 'Payment invalid state',
    message: 'The current payment state does not permit this operation.',
  },
  PAYMENT_AMOUNT_MISMATCH: {
    statusCode: 409,
    error: 'Payment amount mismatch',
    message:
      'The observed provider amount or currency does not match the checkout payment.',
  },
  PAYMENT_WEBHOOK_SIGNATURE_INVALID: {
    statusCode: 400,
    error: 'Payment webhook signature invalid',
    message: 'The webhook signature could not be verified.',
  },
  PAYMENT_REFUND_CONFLICT: {
    statusCode: 409,
    error: 'Payment refund conflict',
    message: 'The compensating refund state conflicts with this operation.',
  },
};

export class PaymentsException extends ApiException {
  constructor(code: PaymentErrorCode) {
    const details = ERROR_DETAILS[code];
    super({ ...details, code });
  }
}
