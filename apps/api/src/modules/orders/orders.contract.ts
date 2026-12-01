export type CheckoutStatus =
  'pending_payment' | 'confirmed' | 'cancelled' | 'expired';

export type CheckoutTerminalStatus = Exclude<CheckoutStatus, 'pending_payment'>;

export interface CreateOrderItemInput {
  productId: string;
  productNameSnapshot: string;
  skuSnapshot: string;
  unitPriceMinor: number;
  quantity: number;
  lineTotalMinor: number;
}

export interface CreateStoreOrderInput {
  organizationId: string;
  storeId: string;
  storeNameSnapshot: string;
  storeSlugSnapshot: string;
  subtotalMinor: number;
  items: readonly CreateOrderItemInput[];
}

export interface CreatePendingCheckoutInput {
  id?: string;
  customerUserId: string;
  sourceCartId: string;
  sourceCartRevision: number;
  idempotencyKey: string;
  requestFingerprint: string;
  totalAmountMinor: number;
  currency: 'USD';
  reservationExpiresAt: Date;
  createdAt?: Date;
  storeOrders: readonly CreateStoreOrderInput[];
}

export interface OrderItemSnapshot {
  id: string;
  storeOrderId: string;
  checkoutId: string;
  organizationId: string;
  storeId: string;
  productId: string;
  productNameSnapshot: string;
  skuSnapshot: string;
  unitPriceMinor: number;
  quantity: number;
  lineTotalMinor: number;
  createdAt: string;
}

export interface StoreOrderDetail {
  id: string;
  checkoutId: string;
  organizationId: string;
  storeId: string;
  storeNameSnapshot: string;
  storeSlugSnapshot: string;
  subtotalMinor: number;
  currency: 'USD';
  createdAt: string;
  items: OrderItemSnapshot[];
}

export interface CheckoutDetail {
  id: string;
  customerUserId: string;
  sourceCartId: string;
  sourceCartRevision: number;
  idempotencyKey: string;
  requestFingerprint: string;
  status: CheckoutStatus;
  totalAmountMinor: number;
  currency: 'USD';
  reservationExpiresAt: string;
  confirmedAt: string | null;
  cancelledAt: string | null;
  expiredAt: string | null;
  createdAt: string;
  updatedAt: string;
  storeOrders: StoreOrderDetail[];
}

export interface LockedCheckout {
  id: string;
  customerUserId: string;
  sourceCartId: string;
  sourceCartRevision: number;
  idempotencyKey: string;
  requestFingerprint: string;
  status: CheckoutStatus;
  totalAmountMinor: number;
  currency: 'USD';
  reservationExpiresAt: Date;
  confirmedAt: Date | null;
  cancelledAt: Date | null;
  expiredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  dbNow: Date;
}
