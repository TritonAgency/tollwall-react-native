// The public `Tollwall` object: a facade over the engine wired to React Native.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState, Linking } from 'react-native';
import type { FetchLike } from './api';
import { TollwallCore, type TollwallOptions, type UiHost } from './core';
import type { TollwallEventListener } from './events';
import { expoApplication, locale, openBrowser, openExternal, platformOS, uuid } from './platform';
import {
  TollwallError,
  type Attributes, type CustomerInfo, type Params, type PurchaseResult, type RegisterResult,
  type TollwallEventName, type TollwallEvents,
} from './types';
import { SDK_VERSION } from './version';

class TollwallClass {
  readonly SDK_VERSION = SDK_VERSION;
  private core: TollwallCore | null = null;
  private ui: UiHost | null = null;
  private infoSubs = new Set<() => void>();
  private unsubs: Array<() => void> = [];
  private pendingListeners: Array<{ name: TollwallEventName; fn: (p: any) => void; off?: () => void }> = [];
  private eventListeners: Array<{ fn: TollwallEventListener; off?: () => void }> = [];

  /** Sets the SDK up. Returns at once; caches load and refresh in the background. */
  configure(options: TollwallOptions): void {
    if (!options || typeof options.apiKey !== 'string' || !/^tw_pk_(test|live)_/.test(options.apiKey)) {
      // eslint-disable-next-line no-console
      console.error('[Tollwall] configure: apiKey must be a public key (tw_pk_test_… or tw_pk_live_…)');
      return;
    }
    this.teardown();
    const app = expoApplication();
    const appVersion = options.appVersion || app?.nativeApplicationVersion || null;
    const { locale: loc, country } = locale();
    const core = new TollwallCore({
      options,
      storage: AsyncStorage,
      fetch: fetch as unknown as FetchLike,
      uuid,
      platform: platformOS,
      appId: app?.applicationId || null,
      device: () => ({ platform: platformOS, app_version: appVersion, sdk_version: SDK_VERSION, locale: loc, country }),
      openBrowser,
      openExternal,
    });
    this.core = core;
    core.setUi(this.ui);
    this.unsubs.push(core.subscribeCustomerInfo(() => this.notifyInfo()));
    for (const l of this.pendingListeners) l.off = core.addListener(l.name, l.fn);
    for (const l of this.eventListeners) l.off = core.onEvent(l.fn);
    const linkSub = Linking.addEventListener('url', (e: { url: string }) => { core.handleDeepLink(e.url); });
    this.unsubs.push(() => linkSub.remove());
    const appSub = AppState.addEventListener('change', (s) => core.appStateChanged(s));
    this.unsubs.push(() => appSub.remove());
    Linking.getInitialURL().then((u) => { if (u) core.handleDeepLink(u); }, () => undefined);
    core.start();
    this.notifyInfo();
  }

  private teardown() {
    for (const u of this.unsubs) u();
    this.unsubs = [];
    for (const l of this.pendingListeners) { l.off?.(); l.off = undefined; }
    for (const l of this.eventListeners) { l.off?.(); l.off = undefined; }
    this.core?.stop();
    this.core = null;
  }

  private notifyInfo() { for (const fn of Array.from(this.infoSubs)) fn(); }

  get isConfigured(): boolean { return !!this.core; }

  /** The current customer id (`$tw_anon:<uuid>` while anonymous). Empty until configured and loaded. */
  get appUserId(): string { return this.core?.appUserId || ''; }

  private need(): TollwallCore {
    if (!this.core) throw new TollwallError('not_configured', 'Call Tollwall.configure() first');
    return this.core;
  }

  /**
   * The gate. Runs `onFeature` when the customer may use the feature, or shows the paywall and runs
   * it after a purchase or restore (or when a paywall that is not gated is closed).
   */
  register(placement: string, params?: Params | (() => void), onFeature?: () => void): Promise<RegisterResult> {
    if (typeof params === 'function') { onFeature = params; params = {}; }
    if (!this.core) {
      // eslint-disable-next-line no-console
      console.warn(`[Tollwall] register("${placement}") before configure(): the feature runs`);
      try { onFeature?.(); } catch (e) { console.error(e); }
      return Promise.resolve({ outcome: 'error', placement, featureRan: true, error: new TollwallError('not_configured', 'Call Tollwall.configure() first') });
    }
    return this.core.register(placement, (params as Params) || {}, onFeature);
  }

  /** The customer's entitlements and purchases. Cached for 5 minutes; the cache is used when offline. */
  customerInfo(opts: { forceRefresh?: boolean } = {}): Promise<CustomerInfo> {
    return this.core ? this.core.customerInfo(!!opts.forceRefresh) : Promise.reject(new TollwallError('not_configured', 'Call Tollwall.configure() first'));
  }

  /** The cached CustomerInfo, or null. */
  get currentCustomerInfo(): CustomerInfo | null { return this.core?.currentCustomerInfo || null; }

  /** From the cache: true while the entitlement is active (offline: until its expiry plus 3 days). */
  hasEntitlement(identifier: string): boolean { return !!this.core && this.core.hasEntitlement(identifier); }

  /** Switches to a signed-in customer. The anonymous customer's purchases move to it. */
  identify(appUserId: string, attributes?: Attributes, options: { userSignature?: string | null } = {}): Promise<void> {
    return this.need().identify(appUserId, attributes || {}, options.userSignature);
  }

  /** Customer attributes (`user.<key>` in placement rules). `null` deletes a key. */
  setAttributes(attributes: Attributes): Promise<void> { return this.need().setAttributes(attributes); }

  /** Signs out: forgets the customer and starts a new anonymous one. */
  reset(): Promise<void> { return this.need().reset(); }

  /** Buys a product outside a paywall (test store sheet, Stripe checkout or the native store). */
  purchase(productIdentifier: string): Promise<PurchaseResult> { return this.need().purchase(productIdentifier); }

  /** Re-reads the customer's purchases from the stores. */
  restore(): Promise<CustomerInfo> { return this.need().restore(); }

  /** A fresh, short-lived link to the customer's subscription page. Open it right away. */
  manageSubscriptionsUrl(): Promise<string> { return this.need().manageSubscriptionsUrl(); }

  /** Opens the customer's subscription page in an in-app browser. */
  openManageSubscriptions(): Promise<void> { return this.need().openManageSubscriptions(); }

  /** Handles the web checkout return link. Called for you from `Linking`; true when the link was TollWall's. */
  handleDeepLink(url: string): boolean { return !!this.core && this.core.handleDeepLink(url); }

  /** Listens to SDK events. Returns a function that removes the listener. Works before configure(). */
  addListener<K extends TollwallEventName>(name: K, fn: (payload: TollwallEvents[K]) => void): () => void {
    const entry: { name: TollwallEventName; fn: (p: any) => void; off?: () => void } = { name, fn };
    if (this.core) entry.off = this.core.addListener(name, fn);
    this.pendingListeners.push(entry);
    return () => {
      entry.off?.();
      this.pendingListeners = this.pendingListeners.filter((x) => x !== entry);
    };
  }

  /**
   * The client event hook: `{ name, properties }` for every TollWall analytics event, synchronously after
   * the SDK handled it, to forward to your own analytics. A listener that throws is ignored.
   * Returns a function that removes the listener. Works before configure().
   */
  onEvent(listener: TollwallEventListener): () => void {
    const entry: { fn: TollwallEventListener; off?: () => void } = { fn: listener };
    if (this.core) entry.off = this.core.onEvent(listener);
    this.eventListeners.push(entry);
    return () => {
      entry.off?.();
      entry.off = undefined;
      this.eventListeners = this.eventListeners.filter((x) => x !== entry);
    };
  }

  /** @internal Customer info changes, for the hooks. */
  subscribeCustomerInfo(fn: () => void): () => void {
    this.infoSubs.add(fn);
    return () => { this.infoSubs.delete(fn); };
  }

  /** @internal The paywall screen and test sheet from <TollwallProvider>. */
  attachUi(ui: UiHost | null) {
    this.ui = ui;
    this.core?.setUi(ui);
  }

  /** @internal */
  get paywallHost(): string { return this.core?.options.paywallHost || 'pay.tollwall.com'; }
}

export const Tollwall = new TollwallClass();
export type { TollwallClass };
