// The SDK engine. No React Native imports: storage, network, clock, device and UI are injected,
// so all of it runs in Jest. Behavior mirrors the TollWall Android SDK (Core.kt).
import { createApi, isFinalRejection, isOffline, isSignatureError, type Api, type FetchLike } from './api';
import { ALLOW, evaluatePlacement, type Evaluation } from './evaluate';
import { ANALYTICS_EVENT_NAMES, eventProperties, type TollwallAnalyticsEventName, type TollwallAnalyticsProperties, type TollwallEventListener } from './events';
import { PaywallSession, type PaywallUiResult } from './paywall';
import { parseJson, type KeyValueStore } from './storage';
import type { StoreAdapter, StorePurchase } from './store';
import {
  TollwallError, UserSignatureError,
  type Attributes, type CustomerInfo, type Params, type PaywallRef, type Product, type PurchaseResult,
  type RegisterResult, type SdkConfig, type TollwallEventName, type TollwallEvents,
} from './types';
import { SDK_VERSION } from './version';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'none';

export interface TollwallOptions {
  /** Public SDK key: `tw_pk_test_…` or `tw_pk_live_…`. */
  apiKey: string;
  /** Your own stable user id. Omit for an anonymous `$tw_anon:<uuid>` customer, created once and kept. */
  appUserId?: string | null;
  /** Signature of `appUserId`, computed on YOUR server: hex HMAC-SHA256(signing secret, appUserId). */
  userSignature?: string | null;
  /** Asked for a signature when the SDK needs one and has none. Result is remembered. */
  userSignatureProvider?: (appUserId: string) => Promise<string | null | undefined> | string | null | undefined;
  /** Customer attributes, available to placement rules as `user.<key>`. */
  attributes?: Attributes;
  /** Deep link the web checkout returns to, e.g. `myapp://tollwall`. Must be an allowed return URL prefix of the project. */
  returnUrl?: string | null;
  /** Google Play / App Store purchases. Without one, products are sold through Stripe or the test store. */
  store?: StoreAdapter | null;
  /** TollWall product identifier → store product id, when they differ. */
  storeProductIds?: Record<string, string>;
  /** Your app's version for the `device.app_version` rule attribute (read from expo-application when installed). */
  appVersion?: string | null;
  logLevel?: LogLevel;
  customerInfoStalenessMs?: number;
  configStalenessMs?: number;
  offlineGraceMs?: number;
  requestTimeoutMs?: number;
  apiOrigin?: string;
  paywallHost?: string;
}

type ResolvedOptions = Required<Omit<TollwallOptions, 'appUserId' | 'userSignature' | 'userSignatureProvider' | 'attributes' | 'returnUrl' | 'store' | 'appVersion'>> & TollwallOptions;

/** The paywall screen and the native test-store sheet, provided by `<TollwallProvider>`. */
export interface UiHost {
  presentPaywall(session: PaywallSession): boolean;
  confirmTestPurchase(product: TestProduct): Promise<boolean>;
}

export interface TestProduct { identifier: string; name: string; priceText: string | null }

export interface CoreDeps {
  options: TollwallOptions;
  storage: KeyValueStore;
  fetch: FetchLike;
  now?: () => number;
  uuid: () => string;
  platform: string;
  appId?: string | null;
  device?: () => Record<string, unknown>;
  /** Opens a checkout or manage page in a browser. Resolves when the browser is known to be closed, if it can tell. */
  openBrowser: (url: string, returnUrl: string | null) => Promise<{ url?: string | null; closed?: boolean } | void>;
  /** Opens a link outside the app (paywall `open_url`). */
  openExternal: (url: string) => void;
  sleep?: (ms: number) => Promise<void>;
  logger?: (level: Exclude<LogLevel, 'none'>, message: string) => void;
}

export const ANONYMOUS_PREFIX = '$tw_anon:';
const RESERVED = ['null', 'none', 'unknown', 'anonymous', 'guest', '0', '-1'];
/** Backoff between customer reads after a web checkout: about 60 seconds in total. */
export const POLL_DELAYS_MS = [0, 1000, 1500, 2000, 3000, 4000, 5000, 6000, 8000, 9000, 10000, 10500];
const FLUSH_AT = 20;
const FLUSH_DELAY_MS = 5000;
const FLUSH_BACKOFF_MS = 30000;
const MAX_QUEUE = 200;
const MAX_EVENT_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_BATCH = 50;
const MAX_EVENT_PARAMS_BYTES = 1000;

/** The spec's app_user_id rules, so a bad id fails here and not on every request. */
export function isValidUserId(id: unknown): id is string {
  if (typeof id !== 'string' || !id.length || id.length > 100 || id !== id.trim() || id.includes('/')) return false;
  for (let i = 0; i < id.length; i++) { const c = id.charCodeAt(i); if (c < 32 || (c >= 127 && c < 160)) return false; }
  return RESERVED.indexOf(id.toLowerCase()) < 0;
}

/** The hosted paywall URL with the query the page expects (spec section 5). */
export function buildPaywallUrl(base: string, apiKey: string, appUserId: string, placement: string | null, returnUrl: string | null | undefined): string {
  const q: string[] = [];
  const add = (k: string, v: string | null | undefined) => { if (v) q.push(k + '=' + encodeURIComponent(v)); };
  add('pk', apiKey); add('user', appUserId); add('embed', 'webview'); add('placement', placement); add('return_url', returnUrl);
  return base + (base.includes('?') ? '&' : '?') + q.join('&');
}

const URL_RE = /^([a-z][a-z0-9+.-]*):\/\/(?:([^/?#@]*)@)?([^/?#:]*)(?::(\d*))?/i;
export function isHttps(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  const m = URL_RE.exec(url);
  return !!m && m[1].toLowerCase() === 'https' && !!m[3];
}
/** https on exactly `host`, default port, no user info. */
export function isOnHost(url: unknown, host: string): boolean {
  if (typeof url !== 'string') return false;
  const m = URL_RE.exec(url);
  return !!m && m[1].toLowerCase() === 'https' && m[2] === undefined && m[3].toLowerCase() === host.toLowerCase() && (!m[4] || m[4] === '443');
}

/** The `tollwall` query value of a return deep link (`success`, `canceled`), "" when absent, null when not ours. */
export function returnOutcome(url: string | null | undefined, returnUrl: string | null | undefined): string | null {
  if (!url || !returnUrl || !url.startsWith(returnUrl)) return null;
  const rest = url.substring(returnUrl.length);
  if (rest.length && '?/#&'.indexOf(rest[0]) < 0) return null;
  const qi = url.indexOf('?');
  const query = qi < 0 ? '' : url.substring(qi + 1).split('#')[0];
  for (const pair of query.split('&')) {
    const [name, value] = pair.split('=');
    if (name === 'tollwall') return value || '';
  }
  return '';
}

interface Identity {
  app_user_id: string;
  anonymous_id: string;
  alias_pending: string | null;
  identify_pending: boolean;
  user_signature: string | null;
  attributes: Record<string, unknown>;
  pending_attributes: Record<string, unknown>;
}

interface QueuedEvent { u: string; at: number; e: Record<string, unknown> }

type Listener<K extends TollwallEventName> = (payload: TollwallEvents[K]) => void;

interface BrowserWait { resolve: (hint: string | null | 'aborted') => void; sawBackground: boolean }

export class TollwallCore {
  readonly options: ResolvedOptions;
  readonly api: Api;
  private readonly deps: CoreDeps;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly prefix: string;

  private identity: Identity = { app_user_id: '', anonymous_id: '', alias_pending: null, identify_pending: false, user_signature: null, attributes: {}, pending_attributes: {} };
  private config: SdkConfig | null = null;
  private configEtag: string | null = null;
  private configFetchedAt = 0;
  private info: CustomerInfo | null = null;
  private customerFetchedAt = 0;
  private queue: QueuedEvent[] = [];
  private lastFlushFailureAt = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimerDue = 0;
  private flushing: Promise<void> | null = null;
  private configFlight: Promise<boolean> | null = null;
  private customerFlight: Promise<TollwallError | null> | null = null;
  private identityChain: Promise<void> = Promise.resolve();
  private warnedSignatureRequired = false;
  private listeners: { [K in TollwallEventName]?: Set<Listener<K>> } = {};
  private infoSubscribers = new Set<(info: CustomerInfo | null) => void>();
  private eventListeners = new Set<TollwallEventListener>();
  /** Active entitlements the SDK last saw (sorted, comma-separated); null before the first customer. */
  private seenEntitlements: string | null = null;
  private ui: UiHost | null = null;
  private session: PaywallSession | null = null;
  private browserWait: BrowserWait | null = null;
  private unsubscribeStore: (() => void) | null = null;
  readonly loaded: Promise<void>;
  private stopped = false;

  constructor(deps: CoreDeps) {
    this.deps = deps;
    const o = deps.options;
    this.options = {
      ...o,
      storeProductIds: o.storeProductIds || {},
      logLevel: o.logLevel || 'warn',
      customerInfoStalenessMs: o.customerInfoStalenessMs ?? 5 * 60 * 1000,
      configStalenessMs: o.configStalenessMs ?? 5 * 60 * 1000,
      offlineGraceMs: o.offlineGraceMs ?? 3 * 24 * 3600 * 1000,
      requestTimeoutMs: o.requestTimeoutMs ?? 5000,
      apiOrigin: (o.apiOrigin || 'https://api.tollwall.com').replace(/\/+$/, ''),
      paywallHost: o.paywallHost || 'pay.tollwall.com',
    };
    this.now = deps.now || (() => Date.now());
    this.sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.prefix = 'tollwall:' + o.apiKey.slice(-12) + ':';
    const headers: Record<string, string> = { 'X-Tollwall-Platform': deps.platform, 'X-Tollwall-Sdk-Version': SDK_VERSION };
    if (deps.appId) headers['X-Tollwall-App'] = deps.appId;
    this.api = createApi(this.options.apiOrigin, o.apiKey, headers, deps.fetch, this.options.requestTimeoutMs);
    this.loaded = this.load().catch((e) => this.log('warn', 'Could not load the cache: ' + String(e)));
  }

  // ------------------------------------------------------------------ logging

  log(level: Exclude<LogLevel, 'none'>, message: string) {
    const order = ['debug', 'info', 'warn', 'error', 'none'];
    if (order.indexOf(level) < order.indexOf(this.options.logLevel)) return;
    if (this.deps.logger) this.deps.logger(level, message);
    else {
      const line = '[Tollwall] ' + message;
      // eslint-disable-next-line no-console
      if (level === 'error') console.error(line); else if (level === 'warn') console.warn(line); else console.log(line);
    }
  }

  private redactedKey() { const k = this.options.apiKey; return k.slice(0, k.lastIndexOf('_') + 1) + '…' + k.slice(-4); }

  // ------------------------------------------------------------------ start and persistence

  /** Syncs with the server in the background. Returns at once. */
  start() {
    void this.loaded.then(async () => {
      this.log('info', 'Configured with ' + this.redactedKey());
      if (this.options.store?.onUnsolicitedPurchase) {
        this.unsubscribeStore = this.options.store.onUnsolicitedPurchase((p) => { void this.handleUnsolicited(p); });
      }
      await this.syncIdentity();
      await this.refreshConfig(false);
      await this.refreshCustomer(false);
      await this.flushEvents();
    });
  }

  /** Stops timers and listeners (tests, or configuring again). */
  stop() {
    this.stopped = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.unsubscribeStore?.();
    this.browserWait?.resolve('aborted');
  }

  private async load() {
    const s = this.deps.storage;
    const [rawId, rawConfig, rawCustomer, rawQueue] = await Promise.all([
      s.getItem(this.prefix + 'identity'), s.getItem(this.prefix + 'config'), s.getItem(this.prefix + 'customer'), s.getItem(this.prefix + 'events'),
    ]);
    const saved = parseJson<Identity>(rawId);
    let switched = false;
    if (saved && typeof saved.anonymous_id === 'string' && saved.anonymous_id) {
      this.identity = {
        app_user_id: saved.app_user_id || saved.anonymous_id,
        anonymous_id: saved.anonymous_id,
        alias_pending: saved.alias_pending || null,
        identify_pending: !!saved.identify_pending,
        user_signature: saved.user_signature || null,
        attributes: saved.attributes || {},
        pending_attributes: saved.pending_attributes || {},
      };
    } else {
      const anon = ANONYMOUS_PREFIX + this.deps.uuid();
      this.identity = { ...this.identity, app_user_id: anon, anonymous_id: anon };
      switched = true;
    }
    const o = this.deps.options;
    const requested = o.appUserId == null ? null : isValidUserId(o.appUserId) ? o.appUserId : null;
    if (o.appUserId != null && requested === null) this.log('error', 'Ignoring an invalid appUserId');
    if (requested && requested !== this.identity.app_user_id) {
      this.switchUser(requested);
      switched = true;
    }
    if (requested && o.userSignature && !requested.startsWith(ANONYMOUS_PREFIX) && this.identity.user_signature !== o.userSignature) {
      this.identity.user_signature = o.userSignature;
      this.identity.identify_pending = true;
      switched = true;
    }
    if (o.attributes) { this.mergeAttributes(this.cleanAttributes(o.attributes)); switched = true; }

    const cfg = parseJson<{ etag: string | null; fetched_at: number; body: SdkConfig }>(rawConfig);
    if (cfg && cfg.body && Array.isArray(cfg.body.placements)) {
      this.config = cfg.body; this.configEtag = cfg.etag || null; this.configFetchedAt = cfg.fetched_at || 0;
    }
    const cust = parseJson<{ app_user_id: string; fetched_at: number; body: CustomerInfo }>(rawCustomer);
    if (cust && cust.app_user_id === this.identity.app_user_id && cust.body && Array.isArray(cust.body.active_entitlements)) {
      this.info = cust.body; this.customerFetchedAt = cust.fetched_at || 0;
      this.seenEntitlements = this.activeEntitlementList();
      this.publishInfo();
    }
    const q = parseJson<QueuedEvent[]>(rawQueue);
    if (Array.isArray(q)) this.queue = q.filter((x) => x && typeof x.u === 'string' && x.e).concat(this.queue);
    if (switched) await this.persistIdentity();
  }

  private persistIdentity() { return this.deps.storage.setItem(this.prefix + 'identity', JSON.stringify(this.identity)).catch(() => undefined); }
  private persistQueue() { return this.deps.storage.setItem(this.prefix + 'events', JSON.stringify(this.queue)).catch(() => undefined); }

  // ------------------------------------------------------------------ identity

  get appUserId(): string { return this.identity.app_user_id; }
  get isAnonymous(): boolean { return this.identity.app_user_id.startsWith(ANONYMOUS_PREFIX); }

  private switchUser(appUserId: string) {
    const id = this.identity;
    const wasAnonymous = id.app_user_id === id.anonymous_id;
    const toAnonymous = appUserId.startsWith(ANONYMOUS_PREFIX);
    if (!wasAnonymous) { id.attributes = {}; id.pending_attributes = {}; }
    id.alias_pending = wasAnonymous && !toAnonymous ? id.anonymous_id : null;
    id.user_signature = null;
    id.identify_pending = true;
    id.app_user_id = appUserId;
  }

  /** The signature to send for `userId`: none for anonymous ids; the stored one; else the provider's. */
  async signatureFor(userId: string): Promise<string | null> {
    if (userId.startsWith(ANONYMOUS_PREFIX) || this.identity.app_user_id !== userId) return null;
    if (this.identity.user_signature) return this.identity.user_signature;
    const provider = this.options.userSignatureProvider;
    if (!provider) return null;
    let provided: string | null | undefined = null;
    try { provided = await provider(userId); } catch (e) { this.log('warn', 'The user signature provider threw: ' + String(e)); }
    if (!provided) return null;
    if (this.identity.app_user_id === userId) {
      this.identity.user_signature = provided;
      await this.persistIdentity();
    }
    return provided;
  }

  private blockedWithoutSignature(userId: string, signature: string | null): boolean {
    if (signature || userId.startsWith(ANONYMOUS_PREFIX)) return false;
    if (!this.config?.signed_user_ids_required) return false;
    if (!this.warnedSignatureRequired) {
      this.warnedSignatureRequired = true;
      this.log('warn', 'This project requires signed user ids, and there is no user signature for the current customer. ' +
        'Pass userSignature to Tollwall.identify() or set the userSignatureProvider option (compute it on your server). Using cached entitlements until then.');
    }
    return true;
  }

  private async noteSignatureError(userId: string, error: unknown) {
    if (!isSignatureError(error)) return;
    const code = (error as TollwallError).code;
    this.log('warn', `User signature problem (${code}): cached entitlements are kept`);
    if (code === 'invalid_user_signature' && this.options.userSignatureProvider && this.identity.app_user_id === userId && this.identity.user_signature) {
      this.identity.user_signature = null;
      await this.persistIdentity();
    }
  }

  private cleanAttributes(attributes: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(attributes || {})) {
      if (!key.length || key.length > 40) { this.log('warn', 'Attribute key dropped (1 to 40 characters allowed)'); continue; }
      const v = attributes[key];
      if (v === null || v === undefined) out[key] = null;
      else if (typeof v === 'boolean' || (typeof v === 'number' && isFinite(v))) out[key] = v;
      else out[key] = String(v).slice(0, 500);
    }
    return out;
  }

  private mergeAttributes(attrs: Record<string, unknown>) {
    for (const key of Object.keys(attrs)) {
      if (attrs[key] === null) delete this.identity.attributes[key]; else this.identity.attributes[key] = attrs[key];
      this.identity.pending_attributes[key] = attrs[key];
    }
  }

  /** Switches to a signed-in customer. An anonymous customer's purchases move to it. */
  async identify(appUserId: string, attributes: Attributes = {}, userSignature?: string | null): Promise<void> {
    if (!isValidUserId(appUserId)) { this.log('error', 'identify: invalid appUserId, ignored'); return; }
    await this.loaded;
    if (this.identity.app_user_id !== appUserId) {
      this.switchUser(appUserId);
      this.customerFetchedAt = 0;
      this.info = null;
      this.publishInfo();
      await this.deps.storage.removeItem(this.prefix + 'customer').catch(() => undefined);
    }
    if (userSignature && !appUserId.startsWith(ANONYMOUS_PREFIX) && this.identity.user_signature !== userSignature) {
      this.identity.user_signature = userSignature;
      this.identity.identify_pending = true;
    }
    this.mergeAttributes(this.cleanAttributes(attributes));
    await this.persistIdentity();
    await this.syncIdentity();
    await this.refreshCustomer(false);
  }

  async setAttributes(attributes: Attributes): Promise<void> {
    const cleaned = this.cleanAttributes(attributes);
    if (!Object.keys(cleaned).length) return;
    await this.loaded;
    this.mergeAttributes(cleaned);
    await this.persistIdentity();
    await this.syncIdentity();
  }

  /** Signs out: forgets the customer and starts a new anonymous one. */
  async reset(): Promise<void> {
    await this.loaded;
    const anon = ANONYMOUS_PREFIX + this.deps.uuid();
    this.identity = { app_user_id: anon, anonymous_id: anon, alias_pending: null, identify_pending: false, user_signature: null, attributes: {}, pending_attributes: {} };
    this.customerFetchedAt = 0;
    this.info = null;
    this.publishInfo();
    await this.deps.storage.removeItem(this.prefix + 'customer').catch(() => undefined);
    await this.persistIdentity();
    await this.refreshCustomer(true);
  }

  private syncIdentity(): Promise<void> {
    const run = this.identityChain.then(() => this.syncIdentityOnce());
    this.identityChain = run.catch(() => undefined);
    return this.identityChain;
  }

  private async syncIdentityOnce() {
    const id = this.identity;
    const userId = id.app_user_id;
    const alias = id.alias_pending;
    const identify = id.identify_pending;
    const attrs = { ...id.pending_attributes };
    if (!identify && !Object.keys(attrs).length) return;
    const signature = await this.signatureFor(userId);
    if (this.blockedWithoutSignature(userId, signature)) return;
    let done = false;
    let body: CustomerInfo | null = null;
    try {
      if (identify) {
        const req: Record<string, unknown> = { app_user_id: userId };
        if (alias) req.anonymous_id = alias;
        if (Object.keys(attrs).length) req.attributes = attrs;
        body = (await this.api.request<CustomerInfo>('POST', '/identify', req, { signature })).data;
      } else {
        body = (await this.api.request<CustomerInfo>('POST', '/customers/' + encodeURIComponent(userId) + '/attributes', { attributes: attrs }, { signature })).data;
      }
      done = true;
    } catch (e) {
      if (isOffline(e)) this.log('debug', 'Identity sync postponed: offline');
      else if (isSignatureError(e)) await this.noteSignatureError(userId, e);
      else { this.log('warn', 'Identity sync rejected: ' + (e as TollwallError).code); done = isFinalRejection(e); }
    }
    if (!done) return;
    if (this.identity.app_user_id === userId) {
      if (identify) { this.identity.identify_pending = false; this.identity.alias_pending = null; }
      for (const k of Object.keys(attrs)) {
        if (k in this.identity.pending_attributes && this.identity.pending_attributes[k] === attrs[k]) delete this.identity.pending_attributes[k];
      }
    }
    await this.persistIdentity();
    if (body) await this.applyCustomer(userId, body);
  }

  // ------------------------------------------------------------------ config

  get sdkConfig(): SdkConfig | null { return this.config; }
  product(identifier: string): Product | null { return this.config?.products.find((p) => p.identifier === identifier) || null; }

  /** Revalidates the project configuration. True when a usable config is in memory. */
  refreshConfig(force: boolean): Promise<boolean> {
    if (this.configFlight) return this.configFlight;
    this.configFlight = (async () => {
      await this.loaded;
      const fresh = this.config && this.now() - this.configFetchedAt < this.options.configStalenessMs;
      if (fresh && !force) return true;
      try {
        const res = await this.api.request<SdkConfig>('GET', '/config', undefined, { etag: this.config ? this.configEtag : null });
        if (res.status === 304 && this.config) {
          this.configFetchedAt = this.now();
        } else if (res.data && Array.isArray(res.data.placements)) {
          this.config = res.data; this.configEtag = res.etag; this.configFetchedAt = this.now();
        } else {
          this.log('warn', 'The configuration could not be read');
        }
        if (this.config) {
          await this.deps.storage.setItem(this.prefix + 'config', JSON.stringify({ etag: this.configEtag, fetched_at: this.configFetchedAt, body: this.config })).catch(() => undefined);
        }
      } catch (e) {
        if (isOffline(e)) this.log('debug', 'Configuration refresh failed: offline');
        else if ((e as TollwallError).status === 401) this.log('error', `The API key ${this.redactedKey()} was rejected`);
        else this.log('warn', 'Configuration refresh failed: ' + (e as TollwallError).code);
      }
      return !!this.config;
    })().finally(() => { this.configFlight = null; });
    return this.configFlight;
  }

  // ------------------------------------------------------------------ customer

  get currentCustomerInfo(): CustomerInfo | null { return this.info; }

  /** Called with the cached CustomerInfo whenever it changes (also to null on identify/reset). */
  subscribeCustomerInfo(fn: (info: CustomerInfo | null) => void): () => void {
    this.infoSubscribers.add(fn);
    return () => { this.infoSubscribers.delete(fn); };
  }

  private publishInfo() {
    for (const fn of Array.from(this.infoSubscribers)) { try { fn(this.info); } catch (e) { this.log('error', 'A customer info subscriber threw: ' + String(e)); } }
  }

  /** Re-reads the customer when the cache is stale (or `force`). Returns the failure, if any. */
  refreshCustomer(force: boolean): Promise<TollwallError | null> {
    if (this.customerFlight && !force) return this.customerFlight;
    const run = (async () => {
      await this.loaded;
      const userId = this.identity.app_user_id;
      const fresh = this.info && this.now() - this.customerFetchedAt < this.options.customerInfoStalenessMs;
      if (fresh && !force) return null;
      const signature = await this.signatureFor(userId);
      if (this.blockedWithoutSignature(userId, signature)) {
        return new UserSignatureError('user_signature_required', 'A user signature is required for this customer', 401);
      }
      try {
        const res = await this.api.request<CustomerInfo>('GET', '/customers/' + encodeURIComponent(userId), undefined, { signature });
        if (res.data) await this.applyCustomer(userId, res.data);
        return null;
      } catch (e) {
        if (isOffline(e)) this.log('debug', 'Customer refresh failed: offline');
        else if (isSignatureError(e)) await this.noteSignatureError(userId, e);
        else this.log('warn', 'Customer refresh failed: ' + (e as TollwallError).code);
        return e instanceof TollwallError ? e : new TollwallError('internal', String(e));
      }
    })();
    const tracked = run.finally(() => { if (this.customerFlight === tracked) this.customerFlight = null; });
    this.customerFlight = tracked;
    return tracked;
  }

  /** One direct read for `userId`, ignoring staleness. Null when it fails. */
  async fetchCustomer(userId: string): Promise<CustomerInfo | null> {
    try {
      const res = await this.api.request<CustomerInfo>('GET', '/customers/' + encodeURIComponent(userId), undefined, { signature: await this.signatureFor(userId) });
      return res.data ? await this.applyCustomer(userId, res.data) : null;
    } catch (e) {
      await this.noteSignatureError(userId, e);
      return null;
    }
  }

  /** Stores a CustomerInfo for `userId` when that is still the current customer. */
  async applyCustomer(userId: string, body: CustomerInfo): Promise<CustomerInfo | null> {
    if (!body || !Array.isArray(body.active_entitlements)) return null;
    if (this.identity.app_user_id !== userId) return body;
    this.customerFetchedAt = this.now();
    const strip = (i: CustomerInfo | null) => (i ? JSON.stringify({ ...i, as_of: null }) : '');
    const changed = strip(this.info) !== strip(body);
    this.info = body;
    this.noteEntitlements();
    await this.deps.storage.setItem(this.prefix + 'customer', JSON.stringify({ app_user_id: userId, fetched_at: this.customerFetchedAt, body })).catch(() => undefined);
    if (changed) { this.publishInfo(); this.emit('customerInfoUpdated', body); }
    return body;
  }

  /** Entitlements that grant access now, from the cache, with the offline grace after a cached expiry. */
  activeEntitlements(): string[] {
    const info = this.info;
    if (!info) return [];
    const now = this.now();
    return info.active_entitlements.filter((id) => {
      const exp = info.entitlements?.[id]?.expires_at;
      const t = exp ? Date.parse(exp) : NaN;
      return isNaN(t) || now < t + this.options.offlineGraceMs;
    });
  }

  private activeEntitlementList(): string { return this.activeEntitlements().slice().sort().join(','); }

  /** Fires `entitlements_changed` when the active set differs from the one last seen (not for the first one). */
  private noteEntitlements() {
    const now = this.activeEntitlementList();
    const before = this.seenEntitlements;
    this.seenEntitlements = now;
    if (before !== null && before !== now) this.publishEvent('entitlements_changed', { entitlements: now });
  }

  hasEntitlement(identifier: string): boolean { return this.activeEntitlements().indexOf(identifier) >= 0; }

  async customerInfo(forceRefresh = false): Promise<CustomerInfo> {
    await this.loaded;
    const failure = await this.refreshCustomer(forceRefresh);
    if (this.info) return this.info;
    throw this.toPublic(failure || new TollwallError('network', 'No customer information'));
  }

  // ------------------------------------------------------------------ placements

  private async withTimeout<T>(p: Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const t = new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), this.options.requestTimeoutMs); });
    try { return await Promise.race([p, t]); } finally { if (timer) clearTimeout(timer); }
  }

  private evaluate(placement: string, params: Params): Evaluation {
    return evaluatePlacement({
      placement: this.config?.placements.find((p) => p.name === placement) || null,
      active_entitlements: this.activeEntitlements(),
      params,
      user: { ...this.identity.attributes },
      device: this.deps.device ? this.deps.device() : {},
      app_user_id: this.identity.app_user_id,
    });
  }

  /** Evaluates `placement` for the current customer (spec section 4). Never throws. */
  async decide(placement: string, params: Params): Promise<{ evaluation: Evaluation; paywall: PaywallRef | null; failedOpen: boolean }> {
    await this.loaded;
    if (!this.config) {
      await this.withTimeout(this.refreshConfig(false));
      if (!this.config) {
        this.log('warn', `No configuration available: "${placement}" is allowed`);
        return { evaluation: ALLOW, paywall: null, failedOpen: true };
      }
    } else if (this.now() - this.configFetchedAt >= this.options.configStalenessMs) {
      void this.refreshConfig(false);
    }
    if (!this.info) await this.withTimeout(this.refreshCustomer(false));
    let evaluation = this.evaluate(placement, params);
    if (this.now() - this.customerFetchedAt >= this.options.customerInfoStalenessMs) {
      if (evaluation.outcome === 'paywall') {
        // Before asking for money, make sure the customer did not buy elsewhere.
        await this.withTimeout(this.refreshCustomer(false));
        evaluation = this.evaluate(placement, params);
      } else {
        void this.refreshCustomer(false);
      }
    }
    const paywall = evaluation.paywall_id ? (this.config?.paywalls || []).find((p) => p.id === evaluation.paywall_id) || null : null;
    return { evaluation, paywall, failedOpen: false };
  }

  setUi(ui: UiHost | null) { this.ui = ui; }
  get uiHost(): UiHost | null { return this.ui; }
  get activeSession(): PaywallSession | null { return this.session; }

  /**
   * The gate: decides for `placement`, then runs `onFeature` or presents the paywall and runs it once
   * the customer is entitled (or closes a paywall that is not gated).
   */
  async register(placement: string, params: Params, onFeature?: () => void): Promise<RegisterResult> {
    const run = () => {
      if (!onFeature) return true;
      try { onFeature(); } catch (e) { this.log('error', 'The feature callback threw: ' + String(e)); }
      return true;
    };
    let decision;
    try {
      decision = await this.decide(placement, params || {});
    } catch (e) {
      this.log('error', `Placement evaluation failed: "${placement}" is allowed`);
      decision = { evaluation: ALLOW, paywall: null, failedOpen: true };
    }
    const ev = decision.evaluation;
    const userId = this.identity.app_user_id;
    this.track('placement_registered', userId, {
      placement, rule_id: ev.rule_id, variant_id: ev.variant_id, paywall_id: ev.paywall_id,
      params: params && Object.keys(params).length ? params : null,
    });
    this.log('info', `register("${placement}") -> ${ev.outcome}`);
    if (ev.outcome === 'allow') return { outcome: 'allowed', placement, featureRan: run() };
    if (ev.outcome === 'holdout') {
      this.track('holdout', userId, { placement, rule_id: ev.rule_id, variant_id: ev.variant_id });
      return { outcome: 'holdout', placement, featureRan: run(), variantId: ev.variant_id || undefined };
    }
    const base = { placement, paywallId: ev.paywall_id || undefined, variantId: ev.variant_id || undefined };
    const paywall = decision.paywall;
    if (!paywall || !isOnHost(paywall.url, this.options.paywallHost)) {
      this.log('error', `Paywall ${ev.paywall_id} is not usable: "${placement}" is allowed`);
      return { ...base, outcome: 'error', featureRan: run(), error: new TollwallError('invalid_paywall', 'The paywall is not usable') };
    }
    if (this.session) {
      this.log('info', `A paywall is already open: register("${placement}") ignored`);
      return { ...base, outcome: 'error', featureRan: false, error: new TollwallError('paywall_open', 'A paywall is already open') };
    }
    const session = new PaywallSession(this, {
      placement, paywallId: paywall.id, ruleId: ev.rule_id, variantId: ev.variant_id, gated: paywall.gated,
    }, buildPaywallUrl(paywall.url, this.options.apiKey, userId, placement, this.options.returnUrl), userId, paywall.close_button !== false);
    let shown = false;
    try { shown = !!this.ui && this.ui.presentPaywall(session); } catch (e) { this.log('error', 'The paywall could not be shown: ' + String(e)); }
    if (!shown) {
      this.log('error', 'No paywall screen: render <TollwallProvider> around your app. The feature did not run.');
      return { ...base, outcome: 'error', featureRan: false, error: new TollwallError('no_provider', 'Render <TollwallProvider> around your app') };
    }
    this.session = session;
    const result: PaywallUiResult = await session.done;
    if (this.session === session) this.session = null;
    this.flushSoon(0);
    const ran = result !== 'declined' || !paywall.gated ? run() : false;
    return { ...base, outcome: result, featureRan: ran };
  }

  // ------------------------------------------------------------------ purchases

  private nativeStoreFor(product: Product | null): StoreAdapter | null {
    const store = this.options.store;
    if (!store || !product) return null;
    return (product.stores || []).indexOf(store.store) >= 0 ? store : null;
  }

  storeProductId(product: Product, store: StoreAdapter): string {
    return this.options.storeProductIds[product.identifier]
      || (store.store === 'app_store' ? product.app_store_product_id : product.play_store_product_id)
      || product.identifier;
  }

  private productForStoreId(storeProductId: string): Product | null {
    const store = this.options.store;
    if (!store || !this.config) return null;
    return this.config.products.find((p) => this.storeProductId(p, store) === storeProductId) || null;
  }

  /**
   * Sends a store purchase to TollWall (`POST /v1/sdk/receipts`). `attribution` is the paywall the
   * purchase started from; restores and purchases that arrive on their own send none (SPEC §4).
   */
  async submitReceipt(
    userId: string, store: StoreAdapter, purchase: StorePurchase, productIdentifier: string | null,
    attribution?: { paywall_id?: string; placement?: string; variant_id?: string | null },
  ): Promise<CustomerInfo | null> {
    const body: Record<string, unknown> = { app_user_id: userId, store: store.store };
    if (productIdentifier) body.product_identifier = productIdentifier;
    if (store.store === 'play_store') {
      if (!productIdentifier) throw new TollwallError('product_not_found', 'Unknown store product ' + purchase.storeProductId);
      body.purchase_token = purchase.token;
    } else if (purchase.token && /^[\w-]+\.[\w-]+\.[\w-]+$/.test(purchase.token)) {
      body.signed_transaction = purchase.token;
    } else {
      body.transaction_id = purchase.transactionId;
    }
    if (attribution?.paywall_id) body.paywall_id = attribution.paywall_id;
    if (attribution?.placement) body.placement = attribution.placement;
    if (attribution?.variant_id) body.variant_id = attribution.variant_id;
    const res = await this.api.request<CustomerInfo>('POST', '/receipts', body, { signature: await this.signatureFor(userId) });
    return res.data ? this.applyCustomer(userId, res.data) : null;
  }

  private async handleUnsolicited(purchase: StorePurchase) {
    await this.loaded;
    const store = this.options.store;
    if (!store) return;
    if (!this.config) await this.refreshConfig(false);
    const product = this.productForStoreId(purchase.storeProductId);
    try {
      await this.submitReceipt(this.identity.app_user_id, store, purchase, product?.identifier || null);
      await store.finish(purchase, false);
    } catch (e) {
      this.log('warn', 'A store purchase could not be sent to TollWall: ' + (this.toPublic(e).code));
    }
  }

  /**
   * One purchase of `productIdentifier`: native store, test store or Stripe web checkout.
   * Shared by the paywall and `purchase()`. `isAborted` lets a closed paywall stop a waiting checkout.
   */
  async runPurchase(
    productIdentifier: string,
    userId: string,
    attribution: { paywall_id?: string; placement?: string; variant_id?: string | null },
    ui: UiHost | null,
    isAborted: () => boolean = () => false,
  ): Promise<{ outcome: 'purchased' | 'canceled' | 'pending'; info: CustomerInfo | null }> {
    await this.loaded;
    if (!this.config) await this.withTimeout(this.refreshConfig(false));
    const product = this.product(productIdentifier);
    const wanted = product?.entitlements || [];
    const entitled = (info: CustomerInfo | null) =>
      !!info && (wanted.length ? wanted.some((e) => info.active_entitlements.indexOf(e) >= 0) : info.active_entitlements.length > 0);

    const store = this.nativeStoreFor(product);
    if (store && product) {
      const purchase = await store.purchase({ storeProductId: this.storeProductId(product, store), type: product.type, appUserId: userId });
      if (!purchase) return { outcome: 'canceled', info: null };
      const info = await this.submitReceipt(userId, store, purchase, productIdentifier, attribution);
      await store.finish(purchase, false).catch((e) => this.log('warn', 'Finishing the store purchase failed: ' + String(e)));
      if (!entitled(info)) throw new TollwallError('internal', 'The purchase granted nothing');
      return { outcome: 'purchased', info };
    }

    const body: Record<string, unknown> = { app_user_id: userId, product_identifier: productIdentifier };
    if (attribution.paywall_id) body.paywall_id = attribution.paywall_id;
    if (attribution.placement) body.placement = attribution.placement;
    if (attribution.variant_id) body.variant_id = attribution.variant_id;
    if (this.options.returnUrl) body.return_url = this.options.returnUrl;
    const signature = await this.signatureFor(userId);
    const res = await this.api.request<Record<string, unknown>>('POST', '/checkout', body, { signature });
    const checkout = res.data || {};
    if (checkout.store === 'test') {
      const token = checkout.token as string;
      if (!token) throw new TollwallError('internal', 'Checkout without a token');
      if (!ui) throw new TollwallError('no_provider', 'Render <TollwallProvider> around your app');
      const described = (checkout.product as Product | undefined) || product;
      const ok = await ui.confirmTestPurchase({
        identifier: productIdentifier,
        name: described?.name || productIdentifier,
        priceText: described?.price?.formatted_period || described?.price?.formatted || null,
      });
      if (!ok || isAborted()) {
        // Spend the token; the answer does not matter to the customer.
        this.api.request('POST', '/purchases/test', { app_user_id: userId, token, outcome: 'cancel' }, { signature }).catch(() => undefined);
        return { outcome: 'canceled', info: null };
      }
      const r = await this.api.request<CustomerInfo>('POST', '/purchases/test', { app_user_id: userId, token, outcome: 'success' }, { signature });
      const info = r.data ? await this.applyCustomer(userId, r.data) : null;
      if (!info || !info.active_entitlements.length) throw new TollwallError('internal', 'The test purchase granted nothing');
      return { outcome: 'purchased', info };
    }
    if (checkout.store === 'stripe') {
      const url = checkout.url;
      if (!isHttps(url)) throw new TollwallError('internal', 'Checkout without a URL');
      const hint = await this.openAndWait(url);
      if (hint === 'aborted') return { outcome: 'canceled', info: null };
      for (const wait of POLL_DELAYS_MS) {
        if (isAborted()) break;
        if (wait) await this.sleep(wait);
        const info = await this.fetchCustomer(userId);
        if (entitled(info)) return { outcome: 'purchased', info };
        if (hint === 'canceled' || this.lastReturnHint === 'canceled') break;
      }
      if (hint === 'success' || this.lastReturnHint === 'success') return { outcome: 'pending', info: this.info };
      return { outcome: 'canceled', info: null };
    }
    throw new TollwallError('store_unavailable', 'This product cannot be bought here');
  }

  private lastReturnHint: string | null = null;

  /** Opens the checkout and resolves when the customer is back: return link, app resumed or browser closed. */
  private openAndWait(url: string): Promise<string | null | 'aborted'> {
    this.lastReturnHint = null;
    this.browserWait?.resolve('aborted');
    return new Promise((resolve) => {
      const wait: BrowserWait = {
        sawBackground: false,
        resolve: (hint) => { if (this.browserWait === wait) this.browserWait = null; resolve(hint); },
      };
      this.browserWait = wait;
      this.deps.openBrowser(url, this.options.returnUrl || null).then((r) => {
        if (this.browserWait !== wait) return;
        if (r && r.url) {
          const hint = returnOutcome(r.url, this.options.returnUrl);
          if (hint !== null) { this.lastReturnHint = hint || null; wait.resolve(hint || null); return; }
        }
        if (r && r.closed) wait.resolve(null);
      }, (e) => {
        this.log('error', 'No browser could open the checkout: ' + String(e));
        wait.resolve('aborted');
      });
    });
  }

  /** Abandons a checkout that is waiting for the browser (the paywall was closed). */
  abortBrowserWait() { this.browserWait?.resolve('aborted'); }

  /** Handles the web checkout return deep link. False when `url` is not the configured return URL. */
  handleDeepLink(url: string | null | undefined): boolean {
    const hint = returnOutcome(url, this.options.returnUrl);
    if (hint === null) return false;
    this.lastReturnHint = hint || null;
    if (this.browserWait) this.browserWait.resolve(hint || null);
    else void this.refreshCustomer(true);
    return true;
  }

  /** App lifecycle: a return to the foreground ends a browser wait and refreshes stale caches. */
  appStateChanged(state: string) {
    if (state !== 'active') {
      if (this.browserWait) this.browserWait.sawBackground = true;
      return;
    }
    if (this.browserWait?.sawBackground) {
      const wait = this.browserWait;
      // Give the return deep link a moment to arrive first: it carries the outcome.
      setTimeout(() => wait.resolve(this.lastReturnHint), 400);
      return;
    }
    if (this.stopped) return;
    void this.refreshConfig(false);
    void this.refreshCustomer(false);
  }

  /** `purchase()` outside a paywall. */
  async purchase(productIdentifier: string): Promise<PurchaseResult> {
    await this.loaded;
    const userId = this.identity.app_user_id;
    const fields = { product_identifier: productIdentifier };
    this.track('purchase_start', userId, fields);
    this.emit('purchaseStarted', { productIdentifier });
    try {
      const r = await this.runPurchase(productIdentifier, userId, {}, this.ui);
      if (r.outcome === 'purchased' && r.info) {
        this.track('purchase_complete', userId, fields);
        this.emit('purchaseCompleted', { productIdentifier, customerInfo: r.info });
      } else if (r.outcome === 'canceled') {
        this.track('purchase_cancel', userId, fields);
        this.emit('purchaseCanceled', { productIdentifier });
      }
      return { outcome: r.outcome, productIdentifier, customerInfo: r.info };
    } catch (e) {
      const pub = this.toPublic(e);
      await this.noteSignatureError(userId, e);
      this.track('purchase_fail', userId, { ...fields, params: { code: pub.code } });
      this.emit('purchaseFailed', { productIdentifier, error: pub });
      throw pub;
    }
  }

  /** Re-reads the customer's purchases from the stores (submits current store purchases first). */
  async restore(userIdOverride?: string, fields: Record<string, unknown> = {}): Promise<CustomerInfo> {
    await this.loaded;
    const userId = userIdOverride || this.identity.app_user_id;
    try {
      const store = this.options.store;
      if (store) {
        if (!this.config) await this.withTimeout(this.refreshConfig(false));
        let current: StorePurchase[] = [];
        try { current = await store.currentPurchases(); } catch (e) { this.log('warn', 'Reading store purchases failed: ' + String(e)); }
        for (const p of current) {
          const product = this.productForStoreId(p.storeProductId);
          try { await this.submitReceipt(userId, store, p, product?.identifier || null); } catch (e) { this.log('warn', 'A store purchase was refused: ' + this.toPublic(e).code); }
        }
      }
      const res = await this.api.request<CustomerInfo>('POST', '/restore', { app_user_id: userId }, { signature: await this.signatureFor(userId) });
      const info = res.data ? await this.applyCustomer(userId, res.data) : null;
      if (!info) throw new TollwallError('internal', 'Unexpected restore response');
      this.track('restore', userId, fields);
      this.emit('restoreCompleted', info);
      return info;
    } catch (e) {
      await this.noteSignatureError(userId, e);
      throw this.toPublic(e);
    }
  }

  /** A fresh, short-lived link to the customer's subscription page. Open it right away. */
  async manageSubscriptionsUrl(): Promise<string> {
    await this.loaded;
    const userId = this.identity.app_user_id;
    try {
      const res = await this.api.request<{ url?: string }>('POST', '/customers/' + encodeURIComponent(userId) + '/manage-session', {}, { signature: await this.signatureFor(userId) });
      const url = res.data?.url;
      if (!isHttps(url)) throw new TollwallError('internal', 'Manage session without a URL');
      return url;
    } catch (e) {
      await this.noteSignatureError(userId, e);
      throw this.toPublic(e);
    }
  }

  async openManageSubscriptions(): Promise<void> {
    const url = await this.manageSubscriptionsUrl();
    await this.deps.openBrowser(url, null);
  }

  openExternal(url: string) { if (isHttps(url)) this.deps.openExternal(url); }

  // ------------------------------------------------------------------ events

  /** Queues an analytics event. Null fields are left out. */
  track(name: string, userId: string | null, fields: Record<string, unknown> = {}) {
    const e: Record<string, unknown> = { name, at: new Date(this.now()).toISOString() };
    for (const k of Object.keys(fields)) if (fields[k] !== null && fields[k] !== undefined) e[k] = fields[k];
    if ((ANALYTICS_EVENT_NAMES as readonly string[]).indexOf(name) >= 0) {
      const props = eventProperties(fields);
      if (name === 'purchase_complete' || name === 'restore') props.entitlements = this.activeEntitlementList();
      this.publishEvent(name as TollwallAnalyticsEventName, props);
    }
    if (e.params !== undefined) {
      let size = Infinity;
      try { size = JSON.stringify(e.params).length; } catch { /* unserializable */ }
      if (size > MAX_EVENT_PARAMS_BYTES) { this.log('debug', `Event "${name}": params over 1 kB were left out`); delete e.params; }
    }
    void this.loaded.then(() => {
      this.queue.push({ u: userId || this.identity.app_user_id, at: this.now(), e });
      this.prune();
      void this.persistQueue();
      const offline = this.now() - this.lastFlushFailureAt < FLUSH_BACKOFF_MS;
      this.flushSoon(this.queue.length >= FLUSH_AT && !offline ? 0 : FLUSH_DELAY_MS);
    });
  }

  private prune() {
    const cutoff = this.now() - MAX_EVENT_AGE_MS;
    this.queue = this.queue.filter((q) => q.at >= cutoff);
    if (this.queue.length > MAX_QUEUE) this.queue = this.queue.slice(this.queue.length - MAX_QUEUE);
  }

  get pendingEventCount() { return this.queue.length; }

  /** Schedules one flush; earlier calls are folded into it. */
  flushSoon(delayMs: number) {
    if (this.stopped) return;
    const due = this.now() + delayMs;
    if (this.flushTimer && this.flushTimerDue <= due) return;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimerDue = due;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushEvents().then(() => {
        if (this.queue.length && this.now() - this.lastFlushFailureAt >= FLUSH_BACKOFF_MS) this.flushSoon(FLUSH_DELAY_MS);
      });
    }, Math.max(0, delayMs));
  }

  flushEvents(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = (async () => {
      while (this.queue.length) {
        const user = this.queue[0].u;
        const batch: QueuedEvent[] = [];
        for (const q of this.queue) { if (q.u === user && batch.length < MAX_BATCH) batch.push(q); }
        try {
          // Any 2xx is final, also a 202 that reports dropped events: those are never sent again.
          await this.api.request('POST', '/events', { app_user_id: user, events: batch.map((b) => b.e) }, { signature: await this.signatureFor(user) });
          this.queue = this.queue.filter((q) => batch.indexOf(q) < 0);
          await this.persistQueue();
        } catch (e) {
          if (isFinalRejection(e)) {
            this.log('warn', `Events rejected (${(e as TollwallError).code}): dropped`);
            this.queue = this.queue.filter((q) => batch.indexOf(q) < 0);
            await this.persistQueue();
          } else {
            this.lastFlushFailureAt = this.now();
            break;
          }
        }
      }
    })().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  // ------------------------------------------------------------------ listeners

  addListener<K extends TollwallEventName>(name: K, fn: Listener<K>): () => void {
    const all = this.listeners as Record<string, Set<Listener<K>> | undefined>;
    const set = all[name] || (all[name] = new Set<Listener<K>>());
    set.add(fn);
    return () => { set.delete(fn); };
  }

  emit<K extends TollwallEventName>(name: K, payload: TollwallEvents[K]) {
    const set = this.listeners[name] as Set<Listener<K>> | undefined;
    if (!set) return;
    for (const fn of Array.from(set)) { try { fn(payload); } catch (e) { this.log('error', 'A listener threw: ' + String(e)); } }
  }

  /** The client event hook: every analytics event, after the SDK handled it. Returns an unsubscribe function. */
  onEvent(listener: TollwallEventListener): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  private publishEvent(name: TollwallAnalyticsEventName, properties: TollwallAnalyticsProperties) {
    if (!this.eventListeners.size) return;
    const props: TollwallAnalyticsProperties = { ...properties, environment: this.options.apiKey.startsWith('tw_pk_live_') ? 'live' : 'test' };
    for (const fn of Array.from(this.eventListeners)) {
      try { fn({ name, properties: { ...props } }); } catch (e) { this.log('error', 'An event listener threw: ' + String(e)); }
    }
  }

  toPublic(error: unknown): TollwallError {
    if (error instanceof UserSignatureError) {
      return new UserSignatureError(error.code, error.code === 'user_signature_required'
        ? 'TollWall needs a user signature for this customer. Pass userSignature to Tollwall.identify() or set the userSignatureProvider option; compute it on your server, never in the app.'
        : 'TollWall rejected the user signature of this customer. It must be hex(HMAC-SHA256(signing secret, appUserId)), computed on your server for exactly this id and environment.', error.status);
    }
    if (error instanceof TollwallError) return error;
    return new TollwallError('internal', error instanceof Error ? error.message : String(error));
  }
}

export type { PaywallSession };
