import { createExpoIapStore, type OpenIapModule } from '../src/iap';

function fakeIap(behavior: (req: any, emit: { update(p: any): void; error(e: any): void }) => void) {
  let onUpdate: (p: any) => void = () => undefined;
  let onError: (e: any) => void = () => undefined;
  const requests: any[] = [];
  const finished: any[] = [];
  const mod: OpenIapModule = {
    initConnection: async () => true,
    fetchProducts: async ({ skus }) => skus.map((id) => ({ id, type: 'subs', subscriptionOffers: [{ offerTokenAndroid: 'offer-' + id }] })),
    requestPurchase: async (req) => { requests.push(req); behavior(req, { update: (p) => onUpdate(p), error: (e) => onError(e) }); return null; },
    finishTransaction: async (args) => { finished.push(args); return null; },
    getAvailablePurchases: async () => [{ id: 't1', productId: 'pro.monthly', purchaseToken: 'tok', purchaseState: 'purchased' }, { id: 't2', productId: 'x', purchaseState: 'pending' }],
    purchaseUpdatedListener: (fn) => { onUpdate = fn; return { remove() { /* */ } }; },
    purchaseErrorListener: (fn) => { onError = fn; return { remove() { /* */ } }; },
  };
  return { mod, requests, finished, emitUpdate: (p: any) => onUpdate(p) };
}

describe('createExpoIapStore', () => {
  it('buys a Play subscription with its offer token and finishes it', async () => {
    const f = fakeIap((req, emit) => setTimeout(() => emit.update({ id: 'GPA.1', productId: req.request.google.skus[0], purchaseToken: 'play-tok', purchaseState: 'purchased' })));
    const store = createExpoIapStore(f.mod, { platform: 'android' });
    expect(store.store).toBe('play_store');
    const p = await store.purchase({ storeProductId: 'pro.monthly', type: 'subscription', appUserId: 'u' });
    expect(f.requests[0]).toEqual({ request: { google: { skus: ['pro.monthly'], subscriptionOffers: [{ sku: 'pro.monthly', offerToken: 'offer-pro.monthly' }] } }, type: 'subs' });
    expect(p).toMatchObject({ storeProductId: 'pro.monthly', token: 'play-tok' });
    await store.finish(p!, false);
    expect(f.finished[0]).toEqual({ purchase: p!.raw, isConsumable: false });
  });

  it('returns null when the customer cancels', async () => {
    const f = fakeIap((_req, emit) => setTimeout(() => emit.error({ code: 'user-cancelled', message: 'x' })));
    const store = createExpoIapStore(f.mod, { platform: 'ios' });
    expect(store.store).toBe('app_store');
    expect(await store.purchase({ storeProductId: 'com.x.pro', type: 'one_time', appUserId: 'u' })).toBeNull();
    expect(f.requests[0]).toEqual({ request: { apple: { sku: 'com.x.pro' } }, type: 'in-app' });
  });

  it('rejects on a store error', async () => {
    const f = fakeIap((_req, emit) => setTimeout(() => emit.error({ code: 'network-error', message: 'offline' })));
    const store = createExpoIapStore(f.mod, { platform: 'ios' });
    await expect(store.purchase({ storeProductId: 'a', type: 'one_time', appUserId: 'u' })).rejects.toThrow('offline');
  });

  it('lists current purchases and reports unsolicited ones', async () => {
    const f = fakeIap(() => undefined);
    const store = createExpoIapStore(f.mod, { platform: 'ios' });
    expect((await store.currentPurchases()).map((p) => p.storeProductId)).toEqual(['pro.monthly']);
    const seen: string[] = [];
    store.onUnsolicitedPurchase!((p) => seen.push(p.storeProductId));
    await new Promise((r) => setTimeout(r, 0));
    f.emitUpdate({ id: '3', productId: 'renewed', purchaseToken: 'jws', purchaseState: 'purchased' });
    expect(seen).toEqual(['renewed']);
  });
});
