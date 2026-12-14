import { buildPaywallUrl, isOnHost, isValidUserId, returnOutcome, TollwallCore } from '../src/core';
import { memoryStore } from '../src/storage';
import type { StoreAdapter, StorePurchase } from '../src/store';
import { config, customer, fakeApi, FakeUi, makeCore, PAYWALL, until } from './helpers';

const cores: TollwallCore[] = [];
function track<T extends { core: TollwallCore }>(x: T): T { cores.push(x.core); return x; }
afterEach(() => { while (cores.length) cores.pop()!.stop(); });

function standardRoutes(state: { active: string[] } = { active: [] }, cfg = config()) {
  return {
    'GET /config': () => ({ body: cfg, etag: '"v1"' }),
    'GET /customers/*': (c: any) => ({ body: customer(decodeURIComponent(c.path.split('/')[2]), state.active) }),
    'POST /identify': (c: any) => ({ body: customer(c.body.app_user_id, state.active) }),
    'POST /events': (c: any) => ({ body: { accepted: c.body.events.length } }),
    'POST /checkout': () => ({ body: { store: 'test', token: 'tok_1', checkout_id: 'co_1', product: cfg.products[0] } }),
    'POST /purchases/test': (c: any) => {
      if (c.body.outcome === 'success') state.active = ['pro'];
      return { body: customer(c.body.app_user_id, state.active) };
    },
    'POST /restore': (c: any) => ({ body: customer(c.body.app_user_id, state.active) }),
    'POST /receipts': (c: any) => { state.active = ['pro']; return { body: customer(c.body.app_user_id, state.active) }; },
  };
}

describe('helpers', () => {
  it('validates user ids like the API', () => {
    expect(isValidUserId('u_123')).toBe(true);
    for (const bad of ['', ' x', 'a/b', 'null', 'Guest', '-1', 'x'.repeat(101), 'a\nb']) expect(isValidUserId(bad)).toBe(false);
  });
  it('builds the paywall URL', () => {
    expect(buildPaywallUrl('https://pay.tollwall.com/p/pw_1', 'tw_pk_test_x', '$tw_anon:1', 'premium', 'myapp://tollwall'))
      .toBe('https://pay.tollwall.com/p/pw_1?pk=tw_pk_test_x&user=%24tw_anon%3A1&embed=webview&placement=premium&return_url=myapp%3A%2F%2Ftollwall');
  });
  it('reads the return link', () => {
    expect(returnOutcome('myapp://tollwall?tollwall=success', 'myapp://tollwall')).toBe('success');
    expect(returnOutcome('myapp://tollwall/x?a=1&tollwall=canceled#f', 'myapp://tollwall')).toBe('canceled');
    expect(returnOutcome('myapp://tollwall', 'myapp://tollwall')).toBe('');
    expect(returnOutcome('myapp://tollwallx?tollwall=success', 'myapp://tollwall')).toBeNull();
    expect(returnOutcome('other://x', 'myapp://tollwall')).toBeNull();
  });
  it('checks the paywall host', () => {
    expect(isOnHost('https://pay.tollwall.com/p/x', 'pay.tollwall.com')).toBe(true);
    expect(isOnHost('https://pay.tollwall.com:443/p/x', 'pay.tollwall.com')).toBe(true);
    expect(isOnHost('http://pay.tollwall.com/p/x', 'pay.tollwall.com')).toBe(false);
    expect(isOnHost('https://evil.com@pay.tollwall.com/', 'pay.tollwall.com')).toBe(false);
    expect(isOnHost('https://pay.tollwall.com.evil.com/', 'pay.tollwall.com')).toBe(false);
  });
});

describe('register', () => {
  it('fails open when TollWall was never reachable', async () => {
    const api = fakeApi({});
    api.setOffline(true);
    const { core } = track(makeCore(api.fetch));
    const ui = new FakeUi(); core.setUi(ui);
    let ran = 0;
    const r = await core.register('premium', {}, () => { ran++; });
    expect(r).toMatchObject({ outcome: 'allowed', featureRan: true });
    expect(ran).toBe(1);
    expect(ui.sessions).toHaveLength(0);
  });

  it('shows the paywall and runs the feature after a test purchase', async () => {
    const api = fakeApi(standardRoutes());
    const { core } = track(makeCore(api.fetch, { returnUrl: 'myapp://tollwall' }));
    const ui = new FakeUi(); core.setUi(ui);
    const presented: string[] = [];
    core.addListener('paywallPresented', (p) => presented.push(p.paywallId));
    let ran = 0;
    const pending = core.register('premium', { n: 2 }, () => { ran++; });
    const session = await until(() => ui.sessions[0], 'paywall');
    expect(session.url).toContain('https://pay.tollwall.com/p/pw_1?pk=tw_pk_test_abcdefghijklmnop&user=%24tw_anon%3A');
    expect(session.url).toContain('&embed=webview&placement=premium&return_url=myapp%3A%2F%2Ftollwall');
    session.handleMessage('{"v":1,"type":"ready","close_button":true,"gated":true}');
    expect(presented).toEqual(['pw_1']);
    session.handleMessage(JSON.stringify({ v: 1, type: 'purchase', product_identifier: 'pro_monthly' }));
    const r = await pending;
    expect(r).toMatchObject({ outcome: 'purchased', featureRan: true, paywallId: 'pw_1', variantId: 'var_a' });
    expect(ran).toBe(1);
    expect(ui.sheets[0]).toEqual({ identifier: 'pro_monthly', name: 'Pro monthly', priceText: '$2.99 / month' });
    const checkout = api.calls.find((c) => c.path === '/checkout')!;
    expect(checkout.body).toMatchObject({ product_identifier: 'pro_monthly', paywall_id: 'pw_1', placement: 'premium', variant_id: 'var_a', return_url: 'myapp://tollwall' });
    expect(checkout.headers['X-Tollwall-Platform']).toBe('android');
    expect(checkout.headers['X-Tollwall-App']).toBe('com.example.app');
    expect(checkout.headers['X-Tollwall-User-Signature']).toBeUndefined();
    expect(core.hasEntitlement('pro')).toBe(true);
    // Entitled now: the next register skips the paywall.
    const again = await core.register('premium', {}, () => { ran++; });
    expect(again.outcome).toBe('allowed');
    expect(ran).toBe(2);
    await core.flushEvents();
    const names = api.calls.filter((c) => c.path === '/events').flatMap((c) => c.body.events.map((e: any) => e.name));
    expect(names).toEqual(expect.arrayContaining(['placement_registered', 'paywall_open', 'purchase_start', 'purchase_complete', 'paywall_close']));
  });

  it('does not run a gated feature when the paywall is closed', async () => {
    const api = fakeApi(standardRoutes());
    const { core } = track(makeCore(api.fetch));
    const ui = new FakeUi(); core.setUi(ui);
    let ran = 0;
    const pending = core.register('premium', {}, () => { ran++; });
    const s = await until(() => ui.sessions[0]);
    s.onPresented();
    s.handleMessage({ type: 'close' });
    expect(await pending).toMatchObject({ outcome: 'declined', featureRan: false });
    expect(ran).toBe(0);
  });

  it('runs the feature when a paywall that is not gated is closed', async () => {
    const api = fakeApi(standardRoutes({ active: [] }, config({ paywalls: [{ ...PAYWALL, gated: false }] })));
    const { core } = track(makeCore(api.fetch));
    const ui = new FakeUi(); core.setUi(ui);
    const pending = core.register('premium', {}, () => undefined);
    (await until(() => ui.sessions[0])).dismiss();
    expect(await pending).toMatchObject({ outcome: 'declined', featureRan: true });
  });

  it('keeps the paywall open when the test sheet is canceled, and spends the token', async () => {
    const api = fakeApi(standardRoutes());
    const { core } = track(makeCore(api.fetch));
    const ui = new FakeUi(); ui.answer = false; core.setUi(ui);
    const pending = core.register('premium', {}, () => undefined);
    const s = await until(() => ui.sessions[0]);
    await s.purchase('pro_monthly');
    expect(s.state).toMatchObject({ busy: false, error: null, finished: false });
    await until(() => api.calls.find((c) => c.path === '/purchases/test' && c.body.outcome === 'cancel'));
    s.dismiss();
    expect((await pending).outcome).toBe('declined');
  });

  it('restores from the paywall, or says nothing was found', async () => {
    const state = { active: [] as string[] };
    const api = fakeApi(standardRoutes(state));
    const { core } = track(makeCore(api.fetch));
    const ui = new FakeUi(); core.setUi(ui);
    const pending = core.register('premium', {}, () => undefined);
    const s = await until(() => ui.sessions[0]);
    await s.restore();
    expect(s.state.error).toBe('No active purchases were found for this account.');
    state.active = ['pro'];
    await s.restore();
    expect(await pending).toMatchObject({ outcome: 'restored', featureRan: true });
  });

  it('does not run a gated feature without a <TollwallProvider>', async () => {
    const api = fakeApi(standardRoutes());
    const { core } = track(makeCore(api.fetch));
    let ran = 0;
    const r = await core.register('premium', {}, () => { ran++; });
    expect(r).toMatchObject({ outcome: 'error', featureRan: false });
    expect(r.error!.code).toBe('no_provider');
    expect(ran).toBe(0);
  });

  it('allows unknown placements and holdouts', async () => {
    const cfg = config({ placements: [{ name: 'h', rules: [{ id: 'r', conditions: {}, variants: [{ id: 'hold', weight: 100, paywall_id: null }] }] }] });
    const api = fakeApi(standardRoutes({ active: [] }, cfg));
    const { core } = track(makeCore(api.fetch));
    expect((await core.register('nope', {}, () => undefined)).outcome).toBe('allowed');
    expect(await core.register('h', {}, () => undefined)).toMatchObject({ outcome: 'holdout', featureRan: true, variantId: 'hold' });
  });
});

describe('caching and identity', () => {
  it('waits for the cache before a foreground refresh (no request without a customer id)', async () => {
    const api = fakeApi(standardRoutes());
    const { core } = track(makeCore(api.fetch));
    core.appStateChanged('active');
    await until(() => api.calls.find((c) => c.path.startsWith('/customers/')));
    expect(api.calls.filter((c) => c.path.startsWith('/customers/')).every((c) => c.path.length > '/customers/'.length)).toBe(true);
  });

  it('keeps identity, config and customer across launches, and stays entitled offline', async () => {
    const api = fakeApi(standardRoutes({ active: ['pro'] }));
    const storage = memoryStore();
    const first = track(makeCore(api.fetch, {}, { storage }));
    first.core.start();
    await until(() => first.core.currentCustomerInfo);
    const id = first.core.appUserId;
    expect(id.startsWith('$tw_anon:')).toBe(true);
    first.core.stop();

    api.setOffline(true);
    const second = track(makeCore(api.fetch, {}, { storage }));
    await second.core.loaded;
    expect(second.core.appUserId).toBe(id);
    expect(second.core.hasEntitlement('pro')).toBe(true);
    let ran = 0;
    expect((await second.core.register('premium', {}, () => { ran++; })).outcome).toBe('allowed');
    expect(ran).toBe(1);
  });

  it('drops an entitlement after its cached expiry plus the offline grace', async () => {
    const past = new Date(Date.now() - 4 * 24 * 3600 * 1000).toISOString();
    const api = fakeApi({ 'GET /customers/*': (c) => ({ body: customer(decodeURIComponent(c.path.split('/')[2]), ['pro'], past) }) });
    const { core } = track(makeCore(api.fetch));
    await core.customerInfo(true);
    expect(core.hasEntitlement('pro')).toBe(false);
  });

  it('identify aliases the anonymous customer and sends the signature', async () => {
    const api = fakeApi(standardRoutes());
    const { core } = track(makeCore(api.fetch));
    await core.loaded;
    const anon = core.appUserId;
    await core.identify('user_42', { plan: 'team' }, 'sig_abc');
    const call = api.calls.find((c) => c.path === '/identify')!;
    expect(call.body).toEqual({ app_user_id: 'user_42', anonymous_id: anon, attributes: { plan: 'team' } });
    expect(call.headers['X-Tollwall-User-Signature']).toBe('sig_abc');
    expect(core.appUserId).toBe('user_42');
    await core.reset();
    expect(core.appUserId).not.toBe(anon);
    expect(core.appUserId.startsWith('$tw_anon:')).toBe(true);
  });

  it('does not send unsigned requests when signed ids are required, and keeps the cache', async () => {
    const api = fakeApi(standardRoutes({ active: [] }, config({ signed_user_ids_required: true })));
    const { core } = track(makeCore(api.fetch, { appUserId: 'user_1' }));
    core.start();
    await until(() => core.sdkConfig);
    await new Promise((r) => setTimeout(r, 50));
    api.calls.length = 0;
    expect((await core.customerInfo(true)).app_user_id).toBe('user_1'); // the cache, untouched
    expect(api.calls.filter((c) => c.path.startsWith('/customers/') || c.path === '/identify')).toHaveLength(0);
  });

  it('asks the signature provider once and remembers the answer', async () => {
    const api = fakeApi(standardRoutes());
    let asked = 0;
    const { core } = track(makeCore(api.fetch, { appUserId: 'user_7', userSignatureProvider: async () => { asked++; return 'sig_7'; } }));
    await core.customerInfo(true);
    await core.customerInfo(true);
    expect(asked).toBe(1);
    expect(api.calls.filter((c) => c.path === '/customers/user_7').every((c) => c.headers['X-Tollwall-User-Signature'] === 'sig_7')).toBe(true);
  });

  it('revalidates the config with its ETag', async () => {
    let n = 0;
    const api = fakeApi({ 'GET /config': (c) => { n++; return c.headers['If-None-Match'] === '"v1"' ? { status: 304 } : { body: config(), etag: '"v1"' }; } });
    const { core } = track(makeCore(api.fetch, { configStalenessMs: 0 }));
    expect(await core.refreshConfig(true)).toBe(true);
    expect(await core.refreshConfig(true)).toBe(true);
    expect(n).toBe(2);
    expect(core.sdkConfig!.placements[0].name).toBe('premium');
  });
});

describe('purchases', () => {
  function fakeStore(store: 'play_store' | 'app_store', token: string | null, current: StorePurchase[] = []): StoreAdapter & { finished: StorePurchase[]; requested: any[] } {
    const finished: StorePurchase[] = [];
    const requested: any[] = [];
    return {
      store, finished, requested,
      async purchase(req) { requested.push(req); return { storeProductId: req.storeProductId, token, transactionId: '2000000123', raw: {} }; },
      async finish(p) { finished.push(p); },
      async currentPurchases() { return current; },
    };
  }

  it('buys through Google Play and sends the purchase token', async () => {
    const cfg = config();
    cfg.products[0].stores = ['test', 'play_store'];
    const api = fakeApi(standardRoutes({ active: [] }, cfg));
    const store = fakeStore('play_store', 'play-token-1');
    const { core } = track(makeCore(api.fetch, { store, storeProductIds: { pro_monthly: 'pro.monthly' } }));
    const r = await core.purchase('pro_monthly');
    expect(r.outcome).toBe('purchased');
    expect(store.requested[0]).toMatchObject({ storeProductId: 'pro.monthly', type: 'subscription' });
    const receipt = api.calls.find((c) => c.path === '/receipts')!;
    expect(receipt.body).toEqual({ app_user_id: core.appUserId, store: 'play_store', product_identifier: 'pro_monthly', purchase_token: 'play-token-1' });
    expect(store.finished).toHaveLength(1);
    expect(api.calls.find((c) => c.path === '/checkout')).toBeUndefined();
  });

  it('buys through the App Store with the signed transaction', async () => {
    const cfg = config();
    cfg.products[0].stores = ['app_store'];
    cfg.products[0].app_store_product_id = 'com.example.pro.monthly';
    const api = fakeApi(standardRoutes({ active: [] }, cfg));
    const store = fakeStore('app_store', 'eyJhbGciOiJFUzI1NiJ9.eyJ0cmFuc2FjdGlvbklkIjoiMiJ9.c2ln');
    const { core } = track(makeCore(api.fetch, { store }));
    await core.purchase('pro_monthly');
    expect(store.requested[0].storeProductId).toBe('com.example.pro.monthly');
    expect(api.calls.find((c) => c.path === '/receipts')!.body).toEqual({
      app_user_id: core.appUserId, store: 'app_store', product_identifier: 'pro_monthly',
      signed_transaction: 'eyJhbGciOiJFUzI1NiJ9.eyJ0cmFuc2FjdGlvbklkIjoiMiJ9.c2ln',
    });
  });

  it('buys the play_store_product_id from the config; storeProductIds still wins', async () => {
    const cfg = config();
    cfg.products[0].stores = ['play_store'];
    cfg.products[0].play_store_product_id = 'com.example.pro.monthly';
    const api = fakeApi(standardRoutes({ active: [] }, cfg));
    const store = fakeStore('play_store', 'play-token-2');
    const { core } = track(makeCore(api.fetch, { store }));
    await core.purchase('pro_monthly');
    expect(store.requested[0].storeProductId).toBe('com.example.pro.monthly');

    const api2 = fakeApi(standardRoutes({ active: [] }, cfg));
    const store2 = fakeStore('play_store', 'play-token-3');
    const { core: core2 } = track(makeCore(api2.fetch, { store: store2, storeProductIds: { pro_monthly: 'override.id' } }));
    await core2.purchase('pro_monthly');
    expect(store2.requested[0].storeProductId).toBe('override.id');
  });

  it('a purchase started from a paywall sends its attribution on the receipt; restores do not', async () => {
    const cfg = config();
    cfg.products[0].stores = ['play_store'];
    cfg.products[0].play_store_product_id = 'com.example.pro.monthly';
    const api = fakeApi(standardRoutes({ active: [] }, cfg));
    const store = fakeStore('play_store', 'play-token-4', [{ storeProductId: 'com.example.pro.monthly', token: 'play-token-old', transactionId: null, raw: {} } as any]);
    const { core } = track(makeCore(api.fetch, { store }));
    const r = await core.runPurchase('pro_monthly', 'u_1', { paywall_id: 'pw_1', placement: 'premium', variant_id: 'var_a' }, null);
    expect(r.outcome).toBe('purchased');
    expect(api.calls.find((c) => c.path === '/receipts')!.body).toEqual({
      app_user_id: 'u_1', store: 'play_store', product_identifier: 'pro_monthly', purchase_token: 'play-token-4',
      paywall_id: 'pw_1', placement: 'premium', variant_id: 'var_a',
    });
    await core.restore();
    const receipts = api.calls.filter((c) => c.path === '/receipts');
    const restored = receipts[receipts.length - 1].body;
    expect(restored).toMatchObject({ purchase_token: 'play-token-old', product_identifier: 'pro_monthly' });
    expect(restored).not.toHaveProperty('paywall_id');
    expect(restored).not.toHaveProperty('placement');
  });

  it('App Store receipts carry attribution too; a missing variant is left out', async () => {
    const cfg = config();
    cfg.products[0].stores = ['app_store'];
    cfg.products[0].app_store_product_id = 'com.example.pro.monthly';
    const api = fakeApi(standardRoutes({ active: [] }, cfg));
    const store = fakeStore('app_store', null);
    const { core } = track(makeCore(api.fetch, { store }));
    await core.runPurchase('pro_monthly', 'u_1', { paywall_id: 'pw_1', placement: 'premium', variant_id: null }, null);
    expect(api.calls.find((c) => c.path === '/receipts')!.body).toEqual({
      app_user_id: 'u_1', store: 'app_store', product_identifier: 'pro_monthly', transaction_id: '2000000123',
      paywall_id: 'pw_1', placement: 'premium',
    });
  });

  it('uses the test store when the product is not on the device store', async () => {
    const api = fakeApi(standardRoutes());
    const store = fakeStore('play_store', 'x');
    const { core } = track(makeCore(api.fetch, { store }));
    core.setUi(new FakeUi());
    expect((await core.purchase('pro_monthly')).outcome).toBe('purchased');
    expect(store.requested).toHaveLength(0);
  });

  it('restore submits the current store purchases first', async () => {
    const cfg = config();
    cfg.products[0].stores = ['app_store'];
    const api = fakeApi(standardRoutes({ active: [] }, cfg));
    const store = fakeStore('app_store', null, [{ storeProductId: 'pro_monthly', token: null, transactionId: '2000000999', raw: {} }]);
    const { core } = track(makeCore(api.fetch, { store }));
    const info = await core.restore();
    expect(info.active_entitlements).toEqual(['pro']);
    const paths = api.calls.map((c) => c.path).filter((p) => p === '/receipts' || p === '/restore');
    expect(paths).toEqual(['/receipts', '/restore']);
    expect(api.calls.find((c) => c.path === '/receipts')!.body).toMatchObject({ store: 'app_store', transaction_id: '2000000999', product_identifier: 'pro_monthly' });
  });

  it('runs a Stripe checkout and polls until the entitlement shows', async () => {
    const state = { active: [] as string[] };
    let reads = 0;
    const routes: any = {
      ...standardRoutes(state),
      'POST /checkout': () => ({ body: { store: 'stripe', url: 'https://checkout.stripe.com/c/pay/cs_1', checkout_id: 'co_1' } }),
      'GET /customers/*': (c: any) => { if (++reads >= 3) state.active = ['pro']; return { body: customer(decodeURIComponent(c.path.split('/')[2]), state.active) }; },
    };
    const api = fakeApi(routes);
    const { core, opened } = track(makeCore(api.fetch, { returnUrl: 'myapp://tollwall' }, {
      openBrowser: async (url) => { opened.push(url); return { url: 'myapp://tollwall?tollwall=success', closed: true }; },
    }));
    const r = await core.purchase('pro_monthly');
    expect(opened).toEqual(['https://checkout.stripe.com/c/pay/cs_1']);
    expect(r.outcome).toBe('purchased');
  });

  it('a Stripe checkout ends when the return link says canceled', async () => {
    const api = fakeApi({ ...standardRoutes(), 'POST /checkout': () => ({ body: { store: 'stripe', url: 'https://checkout.stripe.com/x', checkout_id: 'co' } }) });
    let resolveBrowser!: () => void;
    const { core } = track(makeCore(api.fetch, { returnUrl: 'myapp://tollwall' }, {
      openBrowser: () => new Promise((r) => { resolveBrowser = () => r({}); }),
    }));
    const pending = core.purchase('pro_monthly');
    await until(() => resolveBrowser);
    expect(core.handleDeepLink('myapp://tollwall?tollwall=canceled')).toBe(true);
    expect(core.handleDeepLink('https://example.com')).toBe(false);
    expect((await pending).outcome).toBe('canceled');
  });

  it('mints a manage link', async () => {
    const api = fakeApi({ 'POST /customers/*': () => ({ status: 201, body: { url: 'https://pay.tollwall.com/manage/ms_1', expires_at: 'x' } }) });
    const { core } = track(makeCore(api.fetch));
    expect(await core.manageSubscriptionsUrl()).toBe('https://pay.tollwall.com/manage/ms_1');
  });
});

describe('events', () => {
  it('never resends events the server refused or dropped', async () => {
    let calls = 0;
    const api = fakeApi({ 'POST /events': () => { calls++; return { status: 202, body: { accepted: 0, dropped: 1 } }; } });
    const { core } = track(makeCore(api.fetch));
    core.track('restore', null);
    await until(() => core.pendingEventCount === 1);
    await core.flushEvents();
    expect(core.pendingEventCount).toBe(0);
    await core.flushEvents();
    expect(calls).toBe(1);
  });

  it('keeps events while offline and leaves out params over 1 kB', async () => {
    const api = fakeApi({ 'POST /events': () => ({ body: { accepted: 1 } }) });
    const { core } = track(makeCore(api.fetch));
    api.setOffline(true);
    core.track('placement_registered', null, { placement: 'p', params: { big: 'x'.repeat(2000) } });
    await until(() => core.pendingEventCount === 1);
    await core.flushEvents();
    expect(core.pendingEventCount).toBe(1);
    api.setOffline(false);
    await core.flushEvents();
    expect(core.pendingEventCount).toBe(0);
    const sent = api.calls.find((c) => c.path === '/events')!.body.events[0];
    expect(sent.placement).toBe('p');
    expect(sent.params).toBeUndefined();
  });
});
