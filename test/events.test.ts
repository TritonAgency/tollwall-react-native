import { TollwallCore } from '../src/core';
import { clarityListener, type TollwallAnalyticsEvent } from '../src/events';
import { memoryStore } from '../src/storage';
import { config, customer, fakeApi, FakeUi, makeCore, until } from './helpers';

const cores: TollwallCore[] = [];
function keep<T extends { core: TollwallCore }>(x: T): T { cores.push(x.core); return x; }
afterEach(() => { while (cores.length) cores.pop()!.stop(); });

function routes(state: { active: string[] }) {
  const cfg = config();
  return {
    'GET /config': () => ({ body: cfg, etag: '"v1"' }),
    'GET /customers/*': (c: any) => ({ body: customer(decodeURIComponent(c.path.split('/')[2]), state.active) }),
    'POST /events': (c: any) => ({ body: { accepted: c.body.events.length } }),
    'POST /checkout': () => ({ body: { store: 'test', token: 'tok_1', checkout_id: 'co_1', product: cfg.products[0] } }),
    'POST /purchases/test': (c: any) => {
      if (c.body.outcome === 'success') state.active = ['pro'];
      return { body: customer(c.body.app_user_id, state.active) };
    },
    'POST /restore': (c: any) => ({ body: customer(c.body.app_user_id, state.active) }),
  };
}

describe('onEvent', () => {
  it('sends the analytics events with flat properties and no user id', async () => {
    const state = { active: [] as string[] };
    const api = fakeApi(routes(state));
    const { core } = keep(makeCore(api.fetch));
    core.start();
    await until(() => api.calls.some((c) => c.path.startsWith('/customers/')), 'first customer');
    const ui = new FakeUi(); core.setUi(ui);
    const seen: TollwallAnalyticsEvent[] = [];
    core.onEvent((e) => seen.push(e));
    const pending = core.register('premium', { n: 1 }, () => undefined);
    const s = await until(() => ui.sessions[0], 'paywall');
    s.onPresented();
    await s.purchase('pro_monthly');
    await pending;
    await core.restore();

    expect(seen.map((e) => e.name)).toEqual([
      'placement_registered', 'paywall_open', 'purchase_start', 'entitlements_changed', 'purchase_complete', 'paywall_close', 'restore',
    ]);
    const paywall = { placement: 'premium', paywall_id: 'pw_1', variant_id: 'var_a', rule_id: 'rule_1', environment: 'test' };
    expect(seen[0].properties).toEqual(paywall);
    expect(seen[1].properties).toEqual(paywall);
    expect(seen[2].properties).toEqual({ ...paywall, product_identifier: 'pro_monthly' });
    expect(seen[3].properties).toEqual({ entitlements: 'pro', environment: 'test' });
    expect(seen[4].properties).toEqual({ ...paywall, product_identifier: 'pro_monthly', entitlements: 'pro' });
    expect(seen[6].properties).toEqual({ environment: 'test', entitlements: 'pro' });
    for (const e of seen) {
      expect(JSON.stringify(e)).not.toContain('tw_anon');
      for (const v of Object.values(e.properties)) expect(['string', 'number', 'boolean']).toContain(typeof v);
    }
  });

  it('reports live keys, holdouts, declines and cancels', async () => {
    const api = fakeApi(routes({ active: [] }));
    const { core } = keep(makeCore(api.fetch, { apiKey: 'tw_pk_live_abcdefghijklmnop' }));
    const ui = new FakeUi(); core.setUi(ui);
    const seen: TollwallAnalyticsEvent[] = [];
    core.onEvent((e) => seen.push(e));
    const pending = core.register('premium', {}, () => undefined);
    const s = await until(() => ui.sessions[0], 'paywall');
    s.onPresented();
    s.dismiss();
    await pending;
    expect(seen.map((e) => e.name)).toEqual(['placement_registered', 'paywall_open', 'paywall_decline', 'paywall_close']);
    expect(seen.every((e) => e.properties.environment === 'live')).toBe(true);
    seen.length = 0;
    core.track('holdout', null, { placement: 'premium', rule_id: 'rule_1', variant_id: null });
    expect(seen).toEqual([{ name: 'holdout', properties: { placement: 'premium', rule_id: 'rule_1', environment: 'live' } }]);
  });

  it('ignores a listener that throws, and the others still get the event', async () => {
    const api = fakeApi(routes({ active: [] }));
    const { core } = keep(makeCore(api.fetch));
    const got: string[] = [];
    core.onEvent(() => { throw new Error('boom'); });
    core.onEvent((e) => got.push(e.name));
    const r = await core.register('nothing_here', {}, () => undefined);
    expect(r).toMatchObject({ outcome: 'allowed', featureRan: true });
    expect(got).toEqual(['placement_registered']);
  });

  it('stops after unsubscribe', async () => {
    const api = fakeApi(routes({ active: [] }));
    const { core } = keep(makeCore(api.fetch));
    const got: string[] = [];
    const off = core.onEvent((e) => got.push(e.name));
    await core.register('nothing_here', {}, () => undefined);
    off();
    await core.register('nothing_here', {}, () => undefined);
    expect(got).toEqual(['placement_registered']);
  });

  it('fires entitlements_changed only when the active set changes, not on the first load', async () => {
    const state = { active: ['pro'] };
    const api = fakeApi(routes(state));
    const storage = memoryStore();
    const first = keep(makeCore(api.fetch, {}, { storage }));
    const got: TollwallAnalyticsEvent[] = [];
    first.core.onEvent((e) => got.push(e));
    await first.core.refreshCustomer(true);
    await first.core.refreshCustomer(true);
    expect(got).toEqual([]);
    first.core.stop();

    // Next launch: the cached customer is what the SDK last saw.
    const second = keep(makeCore(api.fetch, {}, { storage }));
    second.core.onEvent((e) => got.push(e));
    await second.core.refreshCustomer(true);
    expect(got).toEqual([]);
    state.active = ['pro', 'extra'];
    await second.core.refreshCustomer(true);
    state.active = [];
    await second.core.refreshCustomer(true);
    expect(got).toEqual([
      { name: 'entitlements_changed', properties: { entitlements: 'extra,pro', environment: 'test' } },
      { name: 'entitlements_changed', properties: { entitlements: '', environment: 'test' } },
    ]);
  });
});

describe('clarityListener', () => {
  it('sets prefixed tags first, then sends the prefixed event; values cut to 255 characters', () => {
    const calls: string[][] = [];
    const listener = clarityListener({
      setCustomTag: (k, v) => { calls.push(['tag', k, v]); },
      sendCustomEvent: (n) => { calls.push(['event', n]); return true; },
    });
    listener({ name: 'purchase_complete', properties: { placement: 'premium', product_identifier: 'x'.repeat(300), environment: 'test' } });
    expect(calls).toEqual([
      ['tag', 'tollwall_placement', 'premium'],
      ['tag', 'tollwall_product_identifier', 'x'.repeat(255)],
      ['tag', 'tollwall_environment', 'test'],
      ['event', 'tollwall_purchase_complete'],
    ]);
  });

  it('works as an onEvent listener, and a failing Clarity never breaks the SDK', async () => {
    const api = fakeApi(routes({ active: [] }));
    const { core } = keep(makeCore(api.fetch));
    const events: string[] = [];
    core.onEvent(clarityListener({ setCustomTag: () => undefined, sendCustomEvent: (n) => { events.push(n); } }));
    core.onEvent(clarityListener({ setCustomTag: () => { throw new Error('no clarity'); }, sendCustomEvent: () => undefined }));
    const r = await core.register('nothing_here', {}, () => undefined);
    expect(r.featureRan).toBe(true);
    expect(events).toEqual(['tollwall_placement_registered']);
  });
});
