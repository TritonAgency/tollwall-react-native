// Native store purchases (Google Play, App Store) are optional: the SDK talks to them through a
// small adapter so apps that sell only through Stripe or the test store need no native module.

export interface StorePurchase {
  /** The store's product id. */
  storeProductId: string;
  /** Google Play: the purchase token. App Store: the StoreKit 2 signed transaction (JWS). */
  token: string | null;
  /** The store transaction id (App Store: numeric transaction id). */
  transactionId: string | null;
  /** The adapter's own object, handed back to `finish`. */
  raw: unknown;
}

export interface StoreAdapter {
  /** `play_store` or `app_store`. */
  readonly store: 'play_store' | 'app_store';
  /**
   * Buys one product. Resolves with the purchase, or `null` when the customer canceled.
   * Rejects on a store error. `appUserId` may be passed to the store as an account hint.
   */
  purchase(req: { storeProductId: string; type: 'subscription' | 'one_time'; appUserId: string }): Promise<StorePurchase | null>;
  /** Marks a purchase as handled once TollWall accepted it (acknowledge / finish transaction). */
  finish(purchase: StorePurchase, consumable: boolean): Promise<void>;
  /** The customer's current store purchases (for restore). */
  currentPurchases(): Promise<StorePurchase[]>;
  /** Purchases that arrive outside a purchase call (renewals, offer codes, interrupted purchases). */
  onUnsolicitedPurchase?(listener: (purchase: StorePurchase) => void): () => void;
}
