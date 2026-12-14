// The client event hook (TollWall spec section 8.3) and the opt-in analytics adapters.

/** Names passed to `Tollwall.onEvent` listeners. */
export type TollwallAnalyticsEventName =
  | 'placement_registered' | 'paywall_open' | 'paywall_close' | 'paywall_decline' | 'holdout'
  | 'purchase_start' | 'purchase_cancel' | 'purchase_fail' | 'purchase_complete' | 'restore'
  | 'entitlements_changed';

/**
 * Flat event properties; a key is absent when unknown. `entitlements` (comma-separated active entitlement ids)
 * is set on `entitlements_changed`, `purchase_complete` and `restore`. Never carries the app user id.
 */
export interface TollwallAnalyticsProperties {
  placement?: string;
  paywall_id?: string;
  variant_id?: string;
  rule_id?: string;
  product_identifier?: string;
  environment?: 'test' | 'live';
  entitlements?: string;
  [key: string]: string | number | boolean | undefined;
}

export interface TollwallAnalyticsEvent {
  name: TollwallAnalyticsEventName;
  properties: TollwallAnalyticsProperties;
}

export type TollwallEventListener = (event: TollwallAnalyticsEvent) => void;

export const ANALYTICS_EVENT_NAMES: readonly TollwallAnalyticsEventName[] = [
  'placement_registered', 'paywall_open', 'paywall_close', 'paywall_decline', 'holdout',
  'purchase_start', 'purchase_cancel', 'purchase_fail', 'purchase_complete', 'restore', 'entitlements_changed',
];

const PROPERTY_KEYS = ['placement', 'paywall_id', 'variant_id', 'rule_id', 'product_identifier'];

/** The listener properties of a tracked event's fields: known keys only, strings/numbers/booleans only. */
export function eventProperties(fields: Record<string, unknown>): TollwallAnalyticsProperties {
  const out: TollwallAnalyticsProperties = {};
  for (const k of PROPERTY_KEYS) {
    const v = fields[k];
    if (typeof v === 'string' ? v.length > 0 : typeof v === 'number' || typeof v === 'boolean') out[k] = v as string | number | boolean;
  }
  return out;
}

/** The two functions of `@microsoft/react-native-clarity` the adapter uses (pass the module itself). */
export interface ClarityLike {
  sendCustomEvent(name: string): unknown;
  setCustomTag(key: string, value: string): unknown;
}

/**
 * Forwards TollWall events to Microsoft Clarity: each property becomes the custom tag `tollwall_<key>`
 * (value cut to 255 characters), then the custom event `tollwall_<name>` is sent.
 *
 * ```ts
 * import * as Clarity from '@microsoft/react-native-clarity';
 * Tollwall.onEvent(clarityListener(Clarity));
 * ```
 */
export function clarityListener(clarity: ClarityLike): TollwallEventListener {
  return ({ name, properties }) => {
    for (const key of Object.keys(properties)) {
      const value = properties[key];
      if (value === undefined || value === null) continue;
      clarity.setCustomTag('tollwall_' + key, String(value).slice(0, 255));
    }
    clarity.sendCustomEvent('tollwall_' + name);
  };
}
