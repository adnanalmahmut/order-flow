export interface ConfirmPaidCheckoutInput {
  checkoutId: string;
  expectedAmountMinor: number;
  expectedCurrency: 'USD';
  actorUserId?: string | null;
}

export interface ConfirmPaidCheckoutResult {
  checkoutId: string;
  status: 'confirmed';
  changed: boolean;
  totalAmountMinor: number;
  currency: 'USD';
  confirmedAt: string;
}

export interface ExpireCheckoutResult {
  checkoutId: string;
  status: 'pending_payment' | 'confirmed' | 'cancelled' | 'expired';
  expiredNow: boolean;
}
