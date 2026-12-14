// Google Play and App Store purchases through expo-iap (or react-native-iap, which has the same
// OpenIAP API). The module is passed in, so apps that do not sell through the stores need neither.
//
//   import * as ExpoIap from 'expo-iap';
//   Tollwall.configure({ apiKey, store: createExpoIapStore(ExpoIap) });
import type { StoreAdapter, StorePurchase } from './store';

/** The part of the OpenIAP API (expo-iap, react-native-iap) the adapter uses. */
export interface OpenIapPurchase {
  id: string;
  productId: string;
  purchaseToken?: string | null;
  purchaseState?: string;
  transactionId?: string | null;
}
export interface OpenIapModule {
  initConnection(...args: any[]): Promise<unknown>;
  fetchProducts(req: { skus: string[]; type?: 'in-app' | 'subs' | 'all' }): Promise<unknown>;
  requestPurchase(req: any): Promise<unknown>;
  finishTransaction(args: { purchase: any; isConsumable?: boolean }): Promise<unknown>;
  getAvailablePurchases(options?: any): Promise<any[]>;
  purchaseUpdatedListener(listener: (p: any) => void): { remove(): void };
  purchaseErrorListener(listener: (e: any) => void): { remove(): void };
}

export interface ExpoIapStoreOptions {
  /** `android` or `ios`. Defaults to react-native's Platform.OS. */
  platform?: string;
}

const CANCELED = ['user-cancelled', 'E_USER_CANCELLED', 'UserCancelled'];

function toStorePurchase(p: OpenIapPurchase): StorePurchase {
  return { storeProductId: p.productId, token: p.purchaseToken || null, transactionId: p.transactionId || p.id || null, raw: p };
}

export function createExpoIapStore(iap: OpenIapModule, options: ExpoIapStoreOptions = {}): StoreAdapter {
  let platform = options.platform;
  if (!platform) {
    try { platform = require('react-native').Platform.OS; } catch { platform = 'android'; }
  }
  const isIos = platform === 'ios';
  let connected: Promise<unknown> | null = null;
  const connect = () => {
    if (!connected) connected = iap.initConnection().catch((e: unknown) => { connected = null; throw e; });
    return connected;
  };
  // One purchase at a time: updates for the requested product resolve it, everything else is unsolicited.
  let pending: { sku: string; resolve: (p: StorePurchase | null) => void; reject: (e: unknown) => void } | null = null;
  const unsolicited = new Set<(p: StorePurchase) => void>();
  let listening = false;
  const listen = () => {
    if (listening) return;
    listening = true;
    iap.purchaseUpdatedListener((p: OpenIapPurchase) => {
      if (!p || p.purchaseState === 'pending') return;
      if (pending && p.productId === pending.sku) {
        const cur = pending; pending = null; cur.resolve(toStorePurchase(p));
        return;
      }
      for (const fn of Array.from(unsolicited)) fn(toStorePurchase(p));
    });
    iap.purchaseErrorListener((e: { code?: string; productId?: string | null; message?: string }) => {
      if (!pending) return;
      const cur = pending; pending = null;
      if (e && CANCELED.indexOf(String(e.code)) >= 0) cur.resolve(null);
      else cur.reject(Object.assign(new Error(e?.message || 'Store purchase failed'), { code: e?.code }));
    });
  };

  return {
    store: isIos ? 'app_store' : 'play_store',

    async purchase({ storeProductId, type, appUserId }) {
      await connect();
      listen();
      if (pending) throw new Error('Another store purchase is running');
      const subs = type === 'subscription';
      let request: Record<string, unknown>;
      if (isIos) {
        request = { apple: { sku: storeProductId } };
      } else {
        const google: Record<string, unknown> = { skus: [storeProductId] };
        if (subs) {
          // Play Billing needs an offer token for a subscription: take the product's first offer.
          const products = (await iap.fetchProducts({ skus: [storeProductId], type: 'subs' })) as any[] | null;
          const product = (products || []).find((x) => x && x.id === storeProductId) || (products || [])[0];
          const offers: any[] = (product && (product.subscriptionOffers || product.subscriptionOfferDetailsAndroid)) || [];
          const offerToken = offers.map((o) => o.offerTokenAndroid || o.offerToken).find(Boolean);
          if (offerToken) google.subscriptionOffers = [{ sku: storeProductId, offerToken }];
        }
        request = { google };
      }
      return new Promise<StorePurchase | null>((resolve, reject) => {
        pending = { sku: storeProductId, resolve, reject };
        iap.requestPurchase({ request, type: subs ? 'subs' : 'in-app' }).then((result: unknown) => {
          // Some versions also resolve with the purchase.
          const list = Array.isArray(result) ? result : result ? [result] : [];
          const match = (list as OpenIapPurchase[]).find((p) => p && p.productId === storeProductId && p.purchaseState !== 'pending');
          if (match && pending && pending.sku === storeProductId) { pending = null; resolve(toStorePurchase(match)); }
        }, (e: { code?: string; message?: string }) => {
          if (!pending) return;
          pending = null;
          if (e && CANCELED.indexOf(String(e.code)) >= 0) resolve(null); else reject(e);
        });
      });
    },

    async finish(purchase, consumable) {
      await connect();
      await iap.finishTransaction({ purchase: purchase.raw, isConsumable: consumable });
    },

    async currentPurchases() {
      await connect();
      const list = await iap.getAvailablePurchases();
      return (list || []).filter((p: OpenIapPurchase) => p && p.purchaseState !== 'pending').map(toStorePurchase);
    },

    onUnsolicitedPurchase(fn) {
      unsolicited.add(fn);
      void connect().then(listen, () => undefined);
      return () => { unsolicited.delete(fn); };
    },
  };
}
