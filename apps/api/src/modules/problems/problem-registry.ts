import { z } from 'zod';

export const ProblemDocSchema = z
  .object({
    slug: z.string().meta({ example: 'validation-error' }),
    title: z.string().meta({ example: 'Validation Error' }),
    status: z.number().int().meta({ example: 400 }),
    description: z.string(),
    possibleCauses: z.array(z.string()),
    howToFix: z.array(z.string()),
    exampleResponse: z.record(z.string(), z.unknown()),
  })
  .meta({ id: 'ProblemDocDto' });

export type ProblemDoc = z.infer<typeof ProblemDocSchema>;

export const ProblemDirectoryResponseSchema = z
  .object({
    total: z.number().int().nonnegative(),
    problems: z.array(ProblemDocSchema),
  })
  .meta({ id: 'ProblemDirectoryResponseDto' });

export type ProblemDirectoryResponseDto = z.infer<
  typeof ProblemDirectoryResponseSchema
>;

export const KNOWN_PROBLEMS: Record<string, ProblemDoc> = {
  'payment-not-found': {
    slug: 'payment-not-found',
    title: 'Payment Not Found',
    status: 404,
    description: 'Payment not found.',
    possibleCauses: [
      'The payment identifier or checkout payment does not exist or belongs to another user.',
    ],
    howToFix: ['Verify the checkout or payment identifier and ownership.'],
    exampleResponse: {
      type: '/api/v1/problems/payment-not-found',
      title: 'Payment Not Found',
      status: 404,
      detail: 'Payment not found.',
      code: 'PAYMENT_NOT_FOUND',
      requestId: 'example-request',
    },
  },
  'payment-customer-ineligible': {
    slug: 'payment-customer-ineligible',
    title: 'Payment Customer Ineligible',
    status: 403,
    description: 'Account is not eligible to pay for this checkout.',
    possibleCauses: [
      'The customer email is unverified or the account is banned.',
    ],
    howToFix: ['Verify account email and standing before initiating payment.'],
    exampleResponse: {
      type: '/api/v1/problems/payment-customer-ineligible',
      title: 'Payment Customer Ineligible',
      status: 403,
      detail: 'Account is not eligible to pay for this checkout.',
      code: 'PAYMENT_CUSTOMER_INELIGIBLE',
      requestId: 'example-request',
    },
  },
  'payment-checkout-not-payable': {
    slug: 'payment-checkout-not-payable',
    title: 'Payment Checkout Not Payable',
    status: 409,
    description: 'The checkout is no longer payable.',
    possibleCauses: [
      'The checkout is already confirmed, cancelled, or past its reservation deadline.',
    ],
    howToFix: ['Read checkout status and create a new checkout if expired.'],
    exampleResponse: {
      type: '/api/v1/problems/payment-checkout-not-payable',
      title: 'Payment Checkout Not Payable',
      status: 409,
      detail: 'The checkout is no longer payable.',
      code: 'PAYMENT_CHECKOUT_NOT_PAYABLE',
      requestId: 'example-request',
    },
  },
  'payment-amount-unsupported': {
    slug: 'payment-amount-unsupported',
    title: 'Payment Amount Unsupported',
    status: 422,
    description:
      'The checkout total is outside the supported USD card payment range.',
    possibleCauses: [
      'Checkout amount is below 50 minor units or above the card processor limit.',
    ],
    howToFix: [
      'Adjust cart quantities so the checkout total is within the supported USD charge range.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/payment-amount-unsupported',
      title: 'Payment Amount Unsupported',
      status: 422,
      detail:
        'The checkout total is outside the supported USD card payment range.',
      code: 'PAYMENT_AMOUNT_UNSUPPORTED',
      requestId: 'example-request',
    },
  },
  'payment-provider-unavailable': {
    slug: 'payment-provider-unavailable',
    title: 'Payment Provider Unavailable',
    status: 503,
    description:
      'The payment provider is temporarily unavailable. Retry safely or check status later.',
    possibleCauses: [
      'Provider network timeout or service disruption during gateway execution.',
    ],
    howToFix: ['Retry payment initiation or read payment status shortly.'],
    exampleResponse: {
      type: '/api/v1/problems/payment-provider-unavailable',
      title: 'Payment Provider Unavailable',
      status: 503,
      detail:
        'The payment provider is temporarily unavailable. Retry safely or check status later.',
      code: 'PAYMENT_PROVIDER_UNAVAILABLE',
      requestId: 'example-request',
    },
  },
  'payment-provider-conflict': {
    slug: 'payment-provider-conflict',
    title: 'Payment Provider Conflict',
    status: 409,
    description:
      'A conflicting provider payment state or reference was detected.',
    possibleCauses: [
      'Provider identity, scope, or state conflicts with persisted payment records.',
    ],
    howToFix: [
      'Inspect payment state or trigger administrative reconciliation.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/payment-provider-conflict',
      title: 'Payment Provider Conflict',
      status: 409,
      detail: 'A conflicting provider payment state or reference was detected.',
      code: 'PAYMENT_PROVIDER_CONFLICT',
      requestId: 'example-request',
    },
  },
  'payment-reconciliation-required': {
    slug: 'payment-reconciliation-required',
    title: 'Payment Reconciliation Required',
    status: 409,
    description: 'Payment state is uncertain and requires reconciliation.',
    possibleCauses: [
      'A previous provider operation is still pending or requires manual review.',
    ],
    howToFix: ['Wait for reconciliation or inspect the payment in admin APIs.'],
    exampleResponse: {
      type: '/api/v1/problems/payment-reconciliation-required',
      title: 'Payment Reconciliation Required',
      status: 409,
      detail: 'Payment state is uncertain and requires reconciliation.',
      code: 'PAYMENT_RECONCILIATION_REQUIRED',
      requestId: 'example-request',
    },
  },
  'payment-invalid-state': {
    slug: 'payment-invalid-state',
    title: 'Payment Invalid State',
    status: 409,
    description: 'The current payment state does not permit this operation.',
    possibleCauses: [
      'An out-of-order or conflicting state transition was attempted.',
    ],
    howToFix: ['Read the current payment status before retrying.'],
    exampleResponse: {
      type: '/api/v1/problems/payment-invalid-state',
      title: 'Payment Invalid State',
      status: 409,
      detail: 'The current payment state does not permit this operation.',
      code: 'PAYMENT_INVALID_STATE',
      requestId: 'example-request',
    },
  },
  'payment-amount-mismatch': {
    slug: 'payment-amount-mismatch',
    title: 'Payment Amount Mismatch',
    status: 409,
    description:
      'The observed provider amount or currency does not match the checkout payment.',
    possibleCauses: [
      'Provider returned a different amount or non-USD currency.',
    ],
    howToFix: ['Inspect the payment for administrative review.'],
    exampleResponse: {
      type: '/api/v1/problems/payment-amount-mismatch',
      title: 'Payment Amount Mismatch',
      status: 409,
      detail:
        'The observed provider amount or currency does not match the checkout payment.',
      code: 'PAYMENT_AMOUNT_MISMATCH',
      requestId: 'example-request',
    },
  },
  'payment-webhook-signature-invalid': {
    slug: 'payment-webhook-signature-invalid',
    title: 'Payment Webhook Signature Invalid',
    status: 400,
    description: 'The webhook signature could not be verified.',
    possibleCauses: [
      'Missing, expired, or invalid Stripe-Signature header on raw request body.',
    ],
    howToFix: [
      'Send a properly signed webhook payload from the configured endpoint.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/payment-webhook-signature-invalid',
      title: 'Payment Webhook Signature Invalid',
      status: 400,
      detail: 'The webhook signature could not be verified.',
      code: 'PAYMENT_WEBHOOK_SIGNATURE_INVALID',
      requestId: 'example-request',
    },
  },
  'payment-refund-conflict': {
    slug: 'payment-refund-conflict',
    title: 'Payment Refund Conflict',
    status: 409,
    description: 'The compensating refund state conflicts with this operation.',
    possibleCauses: [
      'An incompatible refund transition or duplicate refund was attempted.',
    ],
    howToFix: ['Inspect the compensating refund state before retrying.'],
    exampleResponse: {
      type: '/api/v1/problems/payment-refund-conflict',
      title: 'Payment Refund Conflict',
      status: 409,
      detail: 'The compensating refund state conflicts with this operation.',
      code: 'PAYMENT_REFUND_CONFLICT',
      requestId: 'example-request',
    },
  },
  'checkout-empty-cart': {
    slug: 'checkout-empty-cart',
    title: 'Checkout Empty Cart',
    status: 409,
    description: 'The cart is empty. Add items before creating a checkout.',
    possibleCauses: ['The cart contains no items or was already checked out.'],
    howToFix: ['Add available products to the cart and request a new quote.'],
    exampleResponse: {
      type: '/api/v1/problems/checkout-empty-cart',
      title: 'Checkout Empty Cart',
      status: 409,
      detail: 'The cart is empty. Add items before creating a checkout.',
      code: 'CHECKOUT_EMPTY_CART',
      requestId: 'example-request',
    },
  },
  'checkout-quote-changed': {
    slug: 'checkout-quote-changed',
    title: 'Checkout Quote Changed',
    status: 409,
    description:
      'Cart contents, prices, or store metadata changed since the quote was generated. Request a fresh quote before retrying.',
    possibleCauses: [
      'A product price, cart quantity, or store profile changed after the quote.',
    ],
    howToFix: [
      'Call POST /api/v1/checkout/quote to obtain a current quoteToken.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/checkout-quote-changed',
      title: 'Checkout Quote Changed',
      status: 409,
      detail:
        'Cart contents, prices, or store metadata changed since the quote was generated. Request a fresh quote before retrying.',
      code: 'CHECKOUT_QUOTE_CHANGED',
      requestId: 'example-request',
    },
  },
  'checkout-product-unavailable': {
    slug: 'checkout-product-unavailable',
    title: 'Checkout Product Unavailable',
    status: 409,
    description:
      'One or more products or stores in the cart are unavailable for sale. Refresh your quote and remove unavailable items.',
    possibleCauses: ['A product was archived or a store was suspended.'],
    howToFix: ['Refresh the quote and remove unavailable items from the cart.'],
    exampleResponse: {
      type: '/api/v1/problems/checkout-product-unavailable',
      title: 'Checkout Product Unavailable',
      status: 409,
      detail:
        'One or more products or stores in the cart are unavailable for sale. Refresh your quote and remove unavailable items.',
      code: 'CHECKOUT_PRODUCT_UNAVAILABLE',
      requestId: 'example-request',
    },
  },
  'checkout-insufficient-stock': {
    slug: 'checkout-insufficient-stock',
    title: 'Checkout Insufficient Stock',
    status: 409,
    description:
      'Insufficient stock available for one or more cart items. Refresh your quote and adjust quantities.',
    possibleCauses: [
      'Another customer reserved or purchased the remaining units.',
    ],
    howToFix: ['Refresh the quote and lower quantities for low-stock items.'],
    exampleResponse: {
      type: '/api/v1/problems/checkout-insufficient-stock',
      title: 'Checkout Insufficient Stock',
      status: 409,
      detail:
        'Insufficient stock available for one or more cart items. Refresh your quote and adjust quantities.',
      code: 'CHECKOUT_INSUFFICIENT_STOCK',
      requestId: 'example-request',
    },
  },
  'checkout-idempotency-conflict': {
    slug: 'checkout-idempotency-conflict',
    title: 'Checkout Idempotency Conflict',
    status: 409,
    description:
      'The Idempotency-Key was already used with a different checkout request.',
    possibleCauses: [
      'An Idempotency-Key was reused with a different quoteToken.',
    ],
    howToFix: [
      'Retry with the original payload or generate a new UUID Idempotency-Key.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/checkout-idempotency-conflict',
      title: 'Checkout Idempotency Conflict',
      status: 409,
      detail:
        'The Idempotency-Key was already used with a different checkout request.',
      code: 'CHECKOUT_IDEMPOTENCY_CONFLICT',
      requestId: 'example-request',
    },
  },
  'checkout-invalid-state': {
    slug: 'checkout-invalid-state',
    title: 'Checkout Invalid State',
    status: 409,
    description: 'The current checkout state does not permit this operation.',
    possibleCauses: [
      'The checkout is already confirmed or in an incompatible state.',
    ],
    howToFix: ['Read the current checkout status before retrying.'],
    exampleResponse: {
      type: '/api/v1/problems/checkout-invalid-state',
      title: 'Checkout Invalid State',
      status: 409,
      detail: 'The current checkout state does not permit this operation.',
      code: 'CHECKOUT_INVALID_STATE',
      requestId: 'example-request',
    },
  },
  'checkout-expired': {
    slug: 'checkout-expired',
    title: 'Checkout Expired',
    status: 409,
    description: 'The checkout reservation deadline has expired.',
    possibleCauses: [
      'The 15-minute reservation window elapsed before payment confirmation.',
    ],
    howToFix: ['Re-add desired items to the cart and create a new checkout.'],
    exampleResponse: {
      type: '/api/v1/problems/checkout-expired',
      title: 'Checkout Expired',
      status: 409,
      detail: 'The checkout reservation deadline has expired.',
      code: 'CHECKOUT_EXPIRED',
      requestId: 'example-request',
    },
  },
  'checkout-customer-ineligible': {
    slug: 'checkout-customer-ineligible',
    title: 'Checkout Customer Ineligible',
    status: 403,
    description: 'Account is not eligible to create a checkout.',
    possibleCauses: [
      'The customer email is unverified or the account is banned.',
    ],
    howToFix: ['Verify account email and standing before checking out.'],
    exampleResponse: {
      type: '/api/v1/problems/checkout-customer-ineligible',
      title: 'Checkout Customer Ineligible',
      status: 403,
      detail: 'Account is not eligible to create a checkout.',
      code: 'CHECKOUT_CUSTOMER_INELIGIBLE',
      requestId: 'example-request',
    },
  },
  'checkout-not-found': {
    slug: 'checkout-not-found',
    title: 'Checkout Not Found',
    status: 404,
    description: 'Checkout not found.',
    possibleCauses: [
      'The checkout identifier does not exist or is outside the caller scope.',
    ],
    howToFix: ['Verify the checkout identifier and caller permissions.'],
    exampleResponse: {
      type: '/api/v1/problems/checkout-not-found',
      title: 'Checkout Not Found',
      status: 404,
      detail: 'Checkout not found.',
      code: 'CHECKOUT_NOT_FOUND',
      requestId: 'example-request',
    },
  },
  'order-not-found': {
    slug: 'order-not-found',
    title: 'Order Not Found',
    status: 404,
    description: 'Order not found.',
    possibleCauses: [
      'The store order identifier does not exist or belongs to another organization.',
    ],
    howToFix: ['Verify the order identifier and organization scope.'],
    exampleResponse: {
      type: '/api/v1/problems/order-not-found',
      title: 'Order Not Found',
      status: 404,
      detail: 'Order not found.',
      code: 'ORDER_NOT_FOUND',
      requestId: 'example-request',
    },
  },
  'order-invalid-transition': {
    slug: 'order-invalid-transition',
    title: 'Order Invalid Transition',
    status: 409,
    description: 'The checkout status transition is not permitted.',
    possibleCauses: ['The checkout is already in a terminal state.'],
    howToFix: ['Read the current checkout state before retrying.'],
    exampleResponse: {
      type: '/api/v1/problems/order-invalid-transition',
      title: 'Order Invalid Transition',
      status: 409,
      detail: 'The checkout status transition is not permitted.',
      code: 'ORDER_INVALID_TRANSITION',
      requestId: 'example-request',
    },
  },
  'cart-product-not-found': {
    slug: 'cart-product-not-found',
    title: 'Cart Product Not Found',
    status: 404,
    description: 'Product not found.',
    possibleCauses: ['The product identifier does not exist.'],
    howToFix: ['Select a product from the catalog.'],
    exampleResponse: {
      type: '/api/v1/problems/cart-product-not-found',
      title: 'Cart Product Not Found',
      status: 404,
      detail: 'Product not found.',
      code: 'CART_PRODUCT_NOT_FOUND',
      requestId: 'example-request',
    },
  },
  'cart-product-unavailable': {
    slug: 'cart-product-unavailable',
    title: 'Cart Product Unavailable',
    status: 409,
    description: 'This product is unavailable in the requested quantity.',
    possibleCauses: [
      'The product or store is unavailable or there is insufficient stock.',
    ],
    howToFix: ['Check the current cart and choose an available quantity.'],
    exampleResponse: {
      type: '/api/v1/problems/cart-product-unavailable',
      title: 'Cart Product Unavailable',
      status: 409,
      detail: 'This product is unavailable in the requested quantity.',
      code: 'CART_PRODUCT_UNAVAILABLE',
      requestId: 'example-request',
    },
  },
  'cart-item-limit': {
    slug: 'cart-item-limit',
    title: 'Cart Item Limit',
    status: 409,
    description: 'Cart already contains 100 distinct products.',
    possibleCauses: ['All cart slots are occupied.'],
    howToFix: ['Remove a line before adding another product.'],
    exampleResponse: {
      type: '/api/v1/problems/cart-item-limit',
      title: 'Cart Item Limit',
      status: 409,
      detail: 'Cart already contains 100 distinct products.',
      code: 'CART_ITEM_LIMIT',
      requestId: 'example-request',
    },
  },
  'inventory-operation-conflict': {
    slug: 'inventory-operation-conflict',
    title: 'Inventory Operation Conflict',
    status: 409,
    description: 'Operation ID already used with different input.',
    possibleCauses: ['A previous adjustment used the same operation ID.'],
    howToFix: [
      'Retry with identical input or use a new ID for a new adjustment.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/inventory-operation-conflict',
      title: 'Inventory Operation Conflict',
      status: 409,
      detail: 'Operation ID already used with different input.',
      code: 'INVENTORY_OPERATION_CONFLICT',
      requestId: 'example-request',
    },
  },
  'inventory-adjustment-conflict': {
    slug: 'inventory-adjustment-conflict',
    title: 'Inventory Adjustment Conflict',
    status: 409,
    description:
      'Stock adjustment exceeds available quantity or supported bounds.',
    possibleCauses: [
      'The requested amount exceeds available stock or the integer limit.',
    ],
    howToFix: ['Check current stock before submitting another adjustment.'],
    exampleResponse: {
      type: '/api/v1/problems/inventory-adjustment-conflict',
      title: 'Inventory Adjustment Conflict',
      status: 409,
      detail:
        'Stock adjustment exceeds available quantity or supported bounds.',
      code: 'INVENTORY_ADJUSTMENT_CONFLICT',
      requestId: 'example-request',
    },
  },
  'inventory-insufficient-stock': {
    slug: 'inventory-insufficient-stock',
    title: 'Inventory Insufficient Stock',
    status: 409,
    description:
      'Insufficient available inventory for one or more requested items.',
    possibleCauses: ['Available stock is less than the requested quantity.'],
    howToFix: ['Reduce the requested quantity or remove unavailable items.'],
    exampleResponse: {
      type: '/api/v1/problems/inventory-insufficient-stock',
      title: 'Inventory Insufficient Stock',
      status: 409,
      detail:
        'Insufficient available inventory for one or more requested items.',
      code: 'INVENTORY_INSUFFICIENT_STOCK',
      requestId: 'example-request',
    },
  },
  'inventory-reservation-conflict': {
    slug: 'inventory-reservation-conflict',
    title: 'Inventory Reservation Conflict',
    status: 409,
    description:
      'Inventory reservation conflicts with current reservation or tenant state.',
    possibleCauses: [
      'The reservation already exists, transitioned to a conflicting terminal state, or mismatched tenant scope.',
    ],
    howToFix: ['Verify the current checkout and reservation state.'],
    exampleResponse: {
      type: '/api/v1/problems/inventory-reservation-conflict',
      title: 'Inventory Reservation Conflict',
      status: 409,
      detail:
        'Inventory reservation conflicts with current reservation or tenant state.',
      code: 'INVENTORY_RESERVATION_CONFLICT',
      requestId: 'example-request',
    },
  },
  'catalog-conflict': {
    slug: 'catalog-conflict',
    title: 'Catalog Conflict',
    status: 409,
    description: 'Catalog change conflicts with its current state.',
    possibleCauses: [
      'A unique key, reference or lifecycle rule prevents the change.',
    ],
    howToFix: ['Read the current resource and check the requested change.'],
    exampleResponse: {
      type: '/api/v1/problems/catalog-conflict',
      title: 'Catalog Conflict',
      status: 409,
      detail: 'Catalog change conflicts with its current state.',
      code: 'CATALOG_CONFLICT',
      requestId: 'example-request',
    },
  },
  'catalog-not-found': {
    slug: 'catalog-not-found',
    title: 'Catalog Not Found',
    status: 404,
    description: 'Catalog resource not found.',
    possibleCauses: ['The resource is outside the requested scope.'],
    howToFix: ['Check the identifier and visibility.'],
    exampleResponse: {
      type: '/api/v1/problems/catalog-not-found',
      title: 'Catalog Not Found',
      status: 404,
      detail: 'Catalog resource not found.',
      code: 'CATALOG_NOT_FOUND',
      requestId: 'example-request',
    },
  },
  'store-state-conflict': {
    slug: 'store-state-conflict',
    title: 'Store State Conflict',
    status: 409,
    description: 'The current store status does not allow this transition.',
    possibleCauses: ['The store lifecycle changed.'],
    howToFix: ['Read the current status before retrying.'],
    exampleResponse: {
      type: '/api/v1/problems/store-state-conflict',
      title: 'Store State Conflict',
      status: 409,
      detail: 'The current store status does not allow this transition.',
      code: 'STORE_STATE_CONFLICT',
      requestId: 'example-request',
    },
  },
  'store-not-found': {
    slug: 'store-not-found',
    title: 'Store Not Found',
    status: 404,
    description: 'Store not found.',
    possibleCauses: ['The store is outside the requested scope.'],
    howToFix: ['Check the store identifier and visibility.'],
    exampleResponse: {
      type: '/api/v1/problems/store-not-found',
      title: 'Store Not Found',
      status: 404,
      detail: 'Store not found.',
      code: 'STORE_NOT_FOUND',
      requestId: 'example-request',
    },
  },
  'merchant-applicant-no-longer-eligible': {
    slug: 'merchant-applicant-no-longer-eligible',
    title: 'Merchant Applicant No Longer Eligible',
    status: 403,
    description: 'The applicant is no longer eligible for approval.',
    possibleCauses: ['The applicant is no longer eligible for approval.'],
    howToFix: [
      'Check account eligibility and the current application before retrying.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/merchant-applicant-no-longer-eligible',
      title: 'Merchant Applicant No Longer Eligible',
      status: 403,
      detail: 'The applicant is no longer eligible for approval.',
      code: 'MERCHANT_APPLICANT_NO_LONGER_ELIGIBLE',
      requestId: 'example-request',
    },
  },
  'merchant-self-review-forbidden': {
    slug: 'merchant-self-review-forbidden',
    title: 'Merchant Self Review Forbidden',
    status: 403,
    description: 'Applicants cannot review their own applications.',
    possibleCauses: ['Applicants cannot review their own applications.'],
    howToFix: [
      'Check account eligibility and the current application before retrying.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/merchant-self-review-forbidden',
      title: 'Merchant Self Review Forbidden',
      status: 403,
      detail: 'Applicants cannot review their own applications.',
      code: 'MERCHANT_SELF_REVIEW_FORBIDDEN',
      requestId: 'example-request',
    },
  },
  'merchant-application-invalid-state': {
    slug: 'merchant-application-invalid-state',
    title: 'Merchant Application Invalid State',
    status: 409,
    description: 'The requested decision conflicts with the recorded decision.',
    possibleCauses: [
      'The requested decision conflicts with the recorded decision.',
    ],
    howToFix: [
      'Check account eligibility and the current application before retrying.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/merchant-application-invalid-state',
      title: 'Merchant Application Invalid State',
      status: 409,
      detail: 'The requested decision conflicts with the recorded decision.',
      code: 'MERCHANT_APPLICATION_INVALID_STATE',
      requestId: 'example-request',
    },
  },
  'merchant-application-already-pending': {
    slug: 'merchant-application-already-pending',
    title: 'Merchant Application Already Pending',
    status: 409,
    description: 'The applicant already has a pending application.',
    possibleCauses: ['The applicant already has a pending application.'],
    howToFix: [
      'Check account eligibility and the current application before retrying.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/merchant-application-already-pending',
      title: 'Merchant Application Already Pending',
      status: 409,
      detail: 'The applicant already has a pending application.',
      code: 'MERCHANT_APPLICATION_ALREADY_PENDING',
      requestId: 'example-request',
    },
  },
  'merchant-already-exists': {
    slug: 'merchant-already-exists',
    title: 'Merchant Already Exists',
    status: 409,
    description: 'The applicant already owns a store.',
    possibleCauses: ['The applicant already owns a store.'],
    howToFix: [
      'Check account eligibility and the current application before retrying.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/merchant-already-exists',
      title: 'Merchant Already Exists',
      status: 409,
      detail: 'The applicant already owns a store.',
      code: 'MERCHANT_ALREADY_EXISTS',
      requestId: 'example-request',
    },
  },
  'email-verification-required': {
    slug: 'email-verification-required',
    title: 'Email Verification Required',
    status: 403,
    description: 'Verify your email before applying.',
    possibleCauses: ['Verify your email before applying.'],
    howToFix: [
      'Check account eligibility and the current application before retrying.',
    ],
    exampleResponse: {
      type: '/api/v1/problems/email-verification-required',
      title: 'Email Verification Required',
      status: 403,
      detail: 'Verify your email before applying.',
      code: 'EMAIL_VERIFICATION_REQUIRED',
      requestId: 'example-request',
    },
  },
  'application-not-found': {
    slug: 'application-not-found',
    title: 'Application Not Found',
    status: 404,
    description: 'Merchant application not found.',
    possibleCauses: ['Merchant application not found.'],
    howToFix: ['Check the application identifier or submit an application.'],
    exampleResponse: {
      type: '/api/v1/problems/application-not-found',
      title: 'Application Not Found',
      status: 404,
      detail: 'Merchant application not found.',
      code: 'APPLICATION_NOT_FOUND',
      requestId: 'example-request',
    },
  },
  'application-conflict': {
    slug: 'application-conflict',
    title: 'Application Conflict',
    status: 409,
    description:
      'The application conflicts with an existing application or decision.',
    possibleCauses: [
      'The application conflicts with an existing application or decision.',
    ],
    howToFix: ['Read the current application before retrying.'],
    exampleResponse: {
      type: '/api/v1/problems/application-conflict',
      title: 'Application Conflict',
      status: 409,
      detail:
        'The application conflicts with an existing application or decision.',
      code: 'APPLICATION_CONFLICT',
      requestId: 'example-request',
    },
  },
  'merchant-ineligible': {
    slug: 'merchant-ineligible',
    title: 'Merchant Ineligible',
    status: 403,
    description: 'Account is ineligible for this action.',
    possibleCauses: ['Account is ineligible for this action.'],
    howToFix: ['Check account eligibility and reviewer permissions.'],
    exampleResponse: {
      type: '/api/v1/problems/merchant-ineligible',
      title: 'Merchant Ineligible',
      status: 403,
      detail: 'Account is ineligible for this action.',
      code: 'MERCHANT_INELIGIBLE',
      requestId: 'example-request',
    },
  },
  'validation-error': {
    slug: 'validation-error',
    title: 'Validation Error',
    status: 400,
    description:
      'The incoming request payload failed validation against the schema constraints.',
    possibleCauses: [
      'Missing required fields in the request body.',
      'Invalid field format (for example, malformed email or UUID).',
      'Value violates length, numeric, or strict-object constraints.',
    ],
    howToFix: [
      'Inspect the "errors" array in the response to identify invalid fields.',
      'Ensure data types and formats match the API contract.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/validation-error',
      title: 'Validation Error',
      status: 400,
      detail: 'Validation failed',
      code: 'VALIDATION_ERROR',
      requestId: 'f7c8b21a-3e4b-4b21-9a7c-123456789abc',
      errors: [
        {
          path: 'email',
          code: 'invalid_email',
          message: 'Invalid email address format',
        },
      ],
    },
  },
  'organization-scope-invalid': {
    slug: 'organization-scope-invalid',
    title: 'Organization Scope Invalid',
    status: 400,
    description:
      'The :organizationId route parameter is empty or contains surrounding whitespace.',
    possibleCauses: [
      'Passing an empty or whitespace-only organizationId in the path.',
      'Leading or trailing whitespace in the organizationId path segment.',
    ],
    howToFix: [
      'Provide a trimmed, non-empty organization identifier in the route path.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/organization-scope-invalid',
      title: 'Organization Scope Invalid',
      status: 400,
      detail:
        'Route parameter :organizationId must be a non-empty string without surrounding whitespace',
      code: 'ORGANIZATION_SCOPE_INVALID',
      requestId: 'd2e4f6a8-1b3c-4d5e-9f0a-1234567890ab',
    },
  },
  'not-found': {
    slug: 'not-found',
    title: 'Resource Not Found',
    status: 404,
    description: 'The requested resource could not be found on the server.',
    possibleCauses: [
      'The resource ID passed in the URL does not exist.',
      'The resource was previously deleted.',
      'Typo in the endpoint path.',
    ],
    howToFix: [
      'Verify that the resource ID is correct.',
      'Check that the resource has not been removed.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/not-found',
      title: 'Not Found',
      status: 404,
      detail: 'Resource was not found',
      code: 'NOT_FOUND',
      requestId: 'b4a8c1e2-5f3d-4c12-8e9a-987654321def',
    },
  },
  conflict: {
    slug: 'conflict',
    title: 'Conflict',
    status: 409,
    description:
      'The request could not be completed because it conflicts with the current state of the resource.',
    possibleCauses: [
      'An existing record already uses the provided unique field.',
      'Concurrent update conflict.',
    ],
    howToFix: [
      'Use a different unique identifier or value.',
      'Fetch the latest version of the resource before retrying.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/conflict',
      title: 'Conflict',
      status: 409,
      detail: 'Resource already exists',
      code: 'CONFLICT',
      requestId: 'c1d2e3f4-5a6b-7c8d-9e0f-112233445566',
    },
  },
  'too-many-requests': {
    slug: 'too-many-requests',
    title: 'Too Many Requests',
    status: 429,
    description:
      'The client sent too many requests in a given amount of time and exceeded rate limits.',
    possibleCauses: [
      'Exceeded the maximum requests allowed by the throttling policy.',
      'Rapid bursts of requests.',
    ],
    howToFix: [
      'Wait until the rate-limit window resets.',
      'Implement exponential backoff with jitter.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/too-many-requests',
      title: 'Too Many Requests',
      status: 429,
      detail: 'Throttler limit exceeded',
      code: 'TOO_MANY_REQUESTS',
      requestId: 'd9e8f7a6-b5c4-3d2e-1f0a-aabbccddeeff',
    },
  },
  unauthorized: {
    slug: 'unauthorized',
    title: 'Unauthorized',
    status: 401,
    description:
      'Authentication is required or the provided credentials are invalid.',
    possibleCauses: [
      'Missing or expired session cookie or token.',
      'Invalid credentials.',
    ],
    howToFix: [
      'Authenticate to obtain a valid session.',
      'Include valid authentication credentials with the request.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/unauthorized',
      title: 'Unauthorized',
      status: 401,
      detail: 'Authentication required',
      code: 'UNAUTHORIZED',
      requestId: 'e1f2a3b4-c5d6-e7f8-a9b0-123412341234',
    },
  },
  'global-forbidden': {
    slug: 'global-forbidden',
    title: 'Global Forbidden',
    status: 403,
    description:
      'The authenticated user lacks the required platform-level role or permission.',
    possibleCauses: [
      'Caller holds the default user role on a platform admin endpoint.',
      'Caller role does not include the required platform action.',
    ],
    howToFix: [
      'Request the required platform role from a super administrator.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/global-forbidden',
      title: 'Global Forbidden',
      status: 403,
      detail: 'Insufficient platform permissions',
      code: 'GLOBAL_FORBIDDEN',
      requestId: 'a9b8c7d6-e5f4-3210-9876-abcdef123456',
    },
  },
  'organization-forbidden': {
    slug: 'organization-forbidden',
    title: 'Organization Forbidden',
    status: 403,
    description:
      'The caller is either not a member of the target organization or lacks the required role within it.',
    possibleCauses: [
      'User does not belong to the organization specified in the route.',
      'User membership role (for example, member) lacks the required permission.',
    ],
    howToFix: [
      'Verify the target organizationId in the request URL.',
      'Ask an organization owner or admin for the required membership role.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/organization-forbidden',
      title: 'Organization Forbidden',
      status: 403,
      detail: 'Insufficient permissions in this organization',
      code: 'ORGANIZATION_FORBIDDEN',
      requestId: 'f0e1d2c3-b4a5-9f8e-7d6c-554433221100',
    },
  },
  'authorization-failed': {
    slug: 'authorization-failed',
    title: 'Authorization Failed',
    status: 500,
    description:
      'An internal authorization evaluation, policy, or membership lookup failure prevented completing the check. Responses fail closed as HTTP 500 without exposing internal reasons.',
    possibleCauses: [
      'Unknown or corrupted role stored on the user or membership.',
      'Database error during organization membership lookup.',
      'Conflicting or invalid route authorization metadata.',
    ],
    howToFix: [
      'Provide the "requestId" to support to inspect structured server logs.',
    ],
    exampleResponse: {
      type: 'about:blank',
      title: 'Internal Server Error',
      status: 500,
      detail: 'Internal server error',
      code: 'INTERNAL_SERVER_ERROR',
      requestId: 'c3d4e5f6-a7b8-4c9d-0e1f-223344556677',
    },
  },
  'internal-server-error': {
    slug: 'internal-server-error',
    title: 'Internal Server Error',
    status: 500,
    description: 'An unexpected condition prevented fulfilling the request.',
    possibleCauses: [
      'Unhandled application exception.',
      'Database or downstream service failure.',
    ],
    howToFix: [
      'Provide the "requestId" to support for log correlation.',
      'Retry with exponential backoff if transient.',
    ],
    exampleResponse: {
      type: 'https://api.example.com/api/v1/problems/internal-server-error',
      title: 'Internal Server Error',
      status: 500,
      detail: 'Internal server error',
      code: 'INTERNAL_SERVER_ERROR',
      requestId: 'a1b2c3d4-e5f6-7a8b-9c0d-998877665544',
    },
  },
};
