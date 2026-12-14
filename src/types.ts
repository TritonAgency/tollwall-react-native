// Wire types (snake_case, exactly as the TollWall SDK API sends them) and public SDK types.

export type Primitive = string | number | boolean | null;
export type Attributes = Record<string, Primitive>;
export type Params = Record<string, unknown>;

export interface Condition { attr: string; op: string; value?: unknown }
export interface Conditions { all?: Condition[]; any?: Condition[] }
export interface Variant { id: string; weight: number; paywall_id: string | null }
export interface Rule {
  id: string;
  paused?: boolean;
  conditions?: Conditions | null;
  skip_if_entitled?: string[];
  variants?: Variant[];
}
export interface Placement { name: string; paused?: boolean; rules?: Rule[] }

export interface Price {
  amount_cents: number; currency: string; interval: string | null; interval_count: number;
  trial_days: number; formatted: string; formatted_period: string;
}
export interface Product {
  identifier: string; name: string; type: 'subscription' | 'one_time'; price: Price;
  entitlements: string[];
  /** Where this product can be bought with this key: `stripe`, `test`, `play_store`, `app_store`. */
  stores?: string[];
  /** The App Store product id (what StoreKit sells), or null. */
  app_store_product_id?: string | null;
  /** The Google Play product id, when the API sends one. */
  play_store_product_id?: string | null;
}
export interface PaywallRef {
  id: string; identifier: string; gated: boolean; url: string;
  /** Whether the paywall page shows its own close control. */
  close_button?: boolean;
}

/** `GET /v1/sdk/config`. */
export interface SdkConfig {
  project: { id: string; name: string };
  environment: 'live' | 'test';
  signed_user_ids_required?: boolean;
  entitlements: { identifier: string; name: string }[];
  products: Product[];
  offerings: { identifier: string; is_default: boolean; packages: { identifier: string; product_identifier: string }[] }[];
  paywalls: PaywallRef[];
  placements: Placement[];
}

export interface EntitlementInfo {
  active: boolean; product_identifier: string | null; store: string; period_type?: string;
  purchased_at?: string | null; expires_at?: string | null; will_renew?: boolean;
}
export interface PurchaseInfo {
  id: string; product_identifier: string; store: string; status: string; period_type?: string;
  purchased_at?: string | null; expires_at?: string | null; will_renew?: boolean;
}
/** The customer's entitlements and purchases, as the API sends them. */
export interface CustomerInfo {
  app_user_id: string;
  environment: 'live' | 'test';
  entitlements: Record<string, EntitlementInfo>;
  active_entitlements: string[];
  purchases: PurchaseInfo[];
  as_of: string;
}

/** How `register` ended. */
export type Outcome = 'allowed' | 'holdout' | 'purchased' | 'restored' | 'declined' | 'error';

export interface RegisterResult {
  outcome: Outcome;
  placement: string;
  /** Whether the feature callback ran. */
  featureRan: boolean;
  /** Set when a paywall was decided. */
  paywallId?: string;
  variantId?: string;
  /** Set when `outcome` is `error`. */
  error?: TollwallError;
}

export interface PaywallInfo {
  placement: string;
  paywallId: string;
  ruleId: string | null;
  variantId: string | null;
  gated: boolean;
}

/** Result of `purchase()` outside a paywall. */
export interface PurchaseResult {
  /** `purchased`: the customer is entitled. `canceled`: they backed out. `pending`: paid, not confirmed yet. */
  outcome: 'purchased' | 'canceled' | 'pending';
  productIdentifier: string;
  customerInfo: CustomerInfo | null;
}

/** Events for `Tollwall.addListener`. */
export interface TollwallEvents {
  customerInfoUpdated: CustomerInfo;
  paywallPresented: PaywallInfo;
  paywallDismissed: { paywall: PaywallInfo; result: 'purchased' | 'restored' | 'declined' };
  purchaseStarted: { productIdentifier: string };
  purchaseCompleted: { productIdentifier: string; customerInfo: CustomerInfo };
  purchaseCanceled: { productIdentifier: string };
  purchaseFailed: { productIdentifier: string; error: TollwallError };
  restoreCompleted: CustomerInfo;
}
export type TollwallEventName = keyof TollwallEvents;

/** An API or SDK failure. `code` is the API error code, or `network`, `timeout`, `not_configured`, `internal`. */
export class TollwallError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 0) {
    super(message);
    this.name = 'TollwallError';
    this.code = code;
    this.status = status;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** The API refused the request because of the user signature (`invalid_user_signature` or `user_signature_required`). */
export class UserSignatureError extends TollwallError {
  constructor(code: string, message: string, status: number) {
    super(code, message, status);
    this.name = 'UserSignatureError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
