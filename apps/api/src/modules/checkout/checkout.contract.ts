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
