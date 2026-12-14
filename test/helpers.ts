import type { FetchLike } from '../src/api';
import { TollwallCore, type CoreDeps, type TestProduct, type TollwallOptions, type UiHost } from '../src/core';
import type { PaywallSession } from '../src/paywall';
import { memoryStore } from '../src/storage';
import type { CustomerInfo, SdkConfig } from '../src/types';

export interface Call { method: string; path: string; body: any; headers: Record<string, string> }
export type Handler = (call: Call) => { status?: number; body?: unknown; etag?: string } | Promise<{ status?: number; body?: unknown; etag?: string }>;

/** A fake fetch over the SDK API. Routes are "METHOD /path" (path after /v1/sdk, query stripped). */
export function fakeApi(routes: Record<string, Handler>) {
  const calls: Call[] = [];
  let offline = false;
  const fetch: FetchLike = async (url, init) => {
    if (offline) throw new TypeError('Network request failed');
    const path = url.replace(/^https:\/\/api\.tollwall\.com\/v1\/sdk/, '').split('?')[0];
    const call: Call = { method: init.method, path, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers };
    calls.push(call);
    const key = Object.keys(routes).find((k) => {
      const [m, p] = k.split(' ');
      if (m !== init.method) return false;
      if (p.endsWith('*')) return path.startsWith(p.slice(0, -1));
      return p === path;
    });
    const r = key ? await routes[key](call) : { status: 404, body: { error: { code: 'not_found', message: 'nope' } } };
    const status = r.status || 200;
    const text = r.body === undefined ? '' : JSON.stringify(r.body);
    return {
      status, ok: status >= 200 && status < 300,
      headers: { get: (n: string) => (n.toLowerCase() === 'etag' ? r.etag || null : null) },
      text: async () => text,
    };
  };
  return { fetch, calls, setOffline: (v: boolean) => { offline = v; } };
}

export const PAYWALL = { id: 'pw_1', identifier: 'pro_upsell', gated: true, close_button: true, url: 'https://pay.tollwall.com/p/pw_1' };

export function config(over: Partial<SdkConfig> = {}): SdkConfig {
  return {
    project: { id: 'prj_1', name: 'Demo' },
    environment: 'test',
    signed_user_ids_required: false,
    entitlements: [{ identifier: 'pro', name: 'Pro' }],
    products: [{
      identifier: 'pro_monthly', name: 'Pro monthly', type: 'subscription',
      price: { amount_cents: 299, currency: 'usd', interval: 'month', interval_count: 1, trial_days: 0, formatted: '$2.99', formatted_period: '$2.99 / month' },
      entitlements: ['pro'], stores: ['test'], app_store_product_id: null, play_store_product_id: null,
    }],
    offerings: [{ identifier: 'default', is_default: true, packages: [{ identifier: 'monthly', product_identifier: 'pro_monthly' }] }],
    paywalls: [PAYWALL],
    placements: [{
      name: 'premium',
      rules: [{ id: 'rule_1', conditions: {}, skip_if_entitled: ['pro'], variants: [{ id: 'var_a', weight: 100, paywall_id: 'pw_1' }] }],
    }],
    ...over,
  };
}

export function customer(id: string, active: string[] = [], expiresAt: string | null = null): CustomerInfo {
  const entitlements: CustomerInfo['entitlements'] = {};
  for (const e of active) entitlements[e] = { active: true, product_identifier: 'pro_monthly', store: 'test', expires_at: expiresAt };
  return { app_user_id: id, environment: 'test', entitlements, active_entitlements: active, purchases: [], as_of: new Date().toISOString() };
}

export class FakeUi implements UiHost {
  sessions: PaywallSession[] = [];
  sheets: TestProduct[] = [];
  answer = true;
  present = true;
  presentPaywall(s: PaywallSession) { if (!this.present) return false; this.sessions.push(s); return true; }
  async confirmTestPurchase(p: TestProduct) { this.sheets.push(p); return this.answer; }
}

let counter = 0;
export function makeCore(fetch: FetchLike, opts: Partial<TollwallOptions> = {}, deps: Partial<CoreDeps> = {}) {
  const storage = deps.storage || memoryStore();
  const opened: string[] = [];
  const core = new TollwallCore({
    options: { apiKey: 'tw_pk_test_abcdefghijklmnop', requestTimeoutMs: 300, logLevel: 'none', ...opts },
    storage,
    fetch,
    uuid: () => '00000000-0000-4000-8000-' + String(++counter).padStart(12, '0'),
    platform: 'android',
    appId: 'com.example.app',
    device: () => ({ platform: 'android', sdk_version: '0.1.1' }),
    openBrowser: async (url) => { opened.push(url); return {}; },
    openExternal: (url) => { opened.push(url); },
    sleep: async () => undefined,
    ...deps,
  });
  return { core, storage, opened };
}

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Waits until `fn` returns truthy (or fails after ~2 s). */
export async function until<T>(fn: () => T, what = 'condition'): Promise<NonNullable<T>> {
  for (let i = 0; i < 200; i++) {
    const v = fn();
    if (v) return v as NonNullable<T>;
    await tick(10);
  }
  throw new Error('Timed out waiting for ' + what);
}
