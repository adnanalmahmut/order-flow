export type ReservationStatus = 'held' | 'released' | 'consumed';

export interface StockCheckItemInput {
  productId: string;
  organizationId: string;
  storeId: string;
  quantity: number;
}

export interface ReserveItemInput extends StockCheckItemInput {
  orderItemId: string;
}

export interface ReserveBatchInput {
  checkoutId: string;
  actorUserId?: string | null;
  items: readonly ReserveItemInput[];
}

export interface ReservationSummary {
  id: string;
  orderItemId: string;
  checkoutId: string;
  productId: string;
  organizationId: string;
  storeId: string;
  reservedQuantity: number;
  status: ReservationStatus;
  createdAt: string;
  releasedAt: string | null;
  consumedAt: string | null;
}

export interface ReservationTransitionResult {
  checkoutId: string;
  status: Exclude<ReservationStatus, 'held'>;
  changed: boolean;
  reservations: ReservationSummary[];
}
