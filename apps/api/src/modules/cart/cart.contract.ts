export interface CartLineSnapshot {
  id: string;
  productId: string;
  quantity: number;
  slot: number;
}

export interface CartSnapshot {
  id: string;
  revision: number;
  lines: CartLineSnapshot[];
}
