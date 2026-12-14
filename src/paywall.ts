// One paywall presentation: the bridge with the hosted page and the purchase state machine.
// The screen (<TollwallProvider>) renders `state` and forwards what the page asks for.
import type { TollwallCore } from './core';
import type { PaywallInfo } from './types';

export type PaywallUiResult = 'purchased' | 'restored' | 'declined';

export const MESSAGES = {
  purchaseFailed: 'Something went wrong. Please try again.',
  purchasePending: 'Your purchase is still processing. It will unlock shortly.',
  restoreNone: 'No active purchases were found for this account.',
};

export interface PaywallState {
  /** A purchase or restore is running: the page shows a spinner on its button. */
  busy: boolean;
  /** Message the page shows above its button. */
  error: string | null;
  /** The page sent `ready` (or finished loading). */
  presented: boolean;
  finished: boolean;
}

/** A message from the paywall page: `{ v: 1, type, product_identifier?, url?, close_button?, gated? }`. */
export interface BridgeMessage { v?: number; type?: string; product_identifier?: string; url?: string; close_button?: boolean; gated?: boolean }

export function parseBridgeMessage(raw: unknown): BridgeMessage | null {
  let m: unknown = raw;
  if (typeof raw === 'string') { try { m = JSON.parse(raw); } catch { return null; } }
  if (!m || typeof m !== 'object' || typeof (m as BridgeMessage).type !== 'string') return null;
  return m as BridgeMessage;
}

/** The script that answers the page: `window.tollwall.receive({ type: "state", purchasing, error? })`. */
export function stateScript(state: PaywallState): string {
  const msg: Record<string, unknown> = { type: 'state', purchasing: state.busy };
  if (state.error) msg.error = state.error;
  return `(function(){try{if(window.tollwall&&window.tollwall.receive){window.tollwall.receive(${JSON.stringify(JSON.stringify(msg))});}}catch(e){}})();true;`;
}

export class PaywallSession {
  readonly info: PaywallInfo;
  readonly url: string;
  readonly userId: string;
  /** Whether the page draws its own close control (from the config; the page's `ready` may update it). */
  closeButton: boolean;
  state: PaywallState = { busy: false, error: null, presented: false, finished: false };
  readonly done: Promise<PaywallUiResult>;
  private resolveDone!: (r: PaywallUiResult) => void;
  private subscribers = new Set<(s: PaywallState) => void>();
  private currentProduct: string | null = null;
  private aborted = false;

  constructor(private core: TollwallCore, info: PaywallInfo, url: string, userId: string, closeButton: boolean) {
    this.info = info;
    this.url = url;
    this.userId = userId;
    this.closeButton = closeButton;
    this.done = new Promise((r) => { this.resolveDone = r; });
  }

  subscribe(fn: (s: PaywallState) => void): () => void {
    this.subscribers.add(fn);
    return () => { this.subscribers.delete(fn); };
  }

  private set(patch: Partial<PaywallState>) {
    if (this.state.finished && patch.finished === undefined) return;
    this.state = { ...this.state, ...patch };
    for (const fn of Array.from(this.subscribers)) fn(this.state);
  }

  private fields(productIdentifier?: string | null): Record<string, unknown> {
    return {
      placement: this.info.placement, rule_id: this.info.ruleId, variant_id: this.info.variantId,
      paywall_id: this.info.paywallId, product_identifier: productIdentifier || null,
    };
  }

  /** The page loaded and is visible. */
  onPresented() {
    if (this.state.presented || this.state.finished) return;
    this.set({ presented: true });
    this.core.track('paywall_open', this.userId, this.fields());
    this.core.emit('paywallPresented', this.info);
  }

  /** A message from the page through the bridge. */
  handleMessage(raw: unknown) {
    const m = parseBridgeMessage(raw);
    if (!m) return;
    switch (m.type) {
      case 'ready':
        if (typeof m.close_button === 'boolean') this.closeButton = m.close_button;
        this.onPresented();
        break;
      case 'purchase': void this.purchase(m.product_identifier || null); break;
      case 'restore': void this.restore(); break;
      case 'close': this.dismiss(); break;
      case 'open_url': if (m.url) this.core.openExternal(m.url); break;
      default: break;
    }
  }

  async purchase(productIdentifier: string | null) {
    if (!productIdentifier || this.state.busy || this.state.finished) return;
    this.currentProduct = productIdentifier;
    this.set({ busy: true, error: null });
    const fields = this.fields(productIdentifier);
    this.core.track('purchase_start', this.userId, fields);
    this.core.emit('purchaseStarted', { productIdentifier });
    try {
      const r = await this.core.runPurchase(productIdentifier, this.userId, {
        paywall_id: this.info.paywallId, placement: this.info.placement, variant_id: this.info.variantId,
      }, this.uiForPurchases(), () => this.aborted);
      if (this.aborted) return;
      this.currentProduct = null;
      if (r.outcome === 'purchased' && r.info) {
        this.core.track('purchase_complete', this.userId, fields);
        this.core.emit('purchaseCompleted', { productIdentifier, customerInfo: r.info });
        this.finish('purchased');
      } else if (r.outcome === 'pending') {
        this.core.track('purchase_fail', this.userId, { ...fields, params: { code: 'purchase_pending' } });
        this.set({ busy: false, error: MESSAGES.purchasePending });
      } else {
        this.core.track('purchase_cancel', this.userId, fields);
        this.core.emit('purchaseCanceled', { productIdentifier });
        this.set({ busy: false, error: null });
      }
    } catch (e) {
      this.currentProduct = null;
      if (this.aborted) return;
      const pub = this.core.toPublic(e);
      this.core.log('warn', `Purchase of ${productIdentifier} failed: ${pub.code}`);
      this.core.track('purchase_fail', this.userId, { ...fields, params: { code: pub.code } });
      this.core.emit('purchaseFailed', { productIdentifier, error: pub });
      this.set({ busy: false, error: MESSAGES.purchaseFailed });
    }
  }

  private uiForPurchases() {
    return this.core.uiHost;
  }

  async restore() {
    if (this.state.busy || this.state.finished) return;
    this.set({ busy: true, error: null });
    try {
      const info = await this.core.restore(this.userId, this.fields());
      if (this.state.finished) return;
      if (info.active_entitlements.length) this.finish('restored');
      else this.set({ busy: false, error: MESSAGES.restoreNone });
    } catch (e) {
      this.core.log('warn', 'Restore failed: ' + this.core.toPublic(e).code);
      this.set({ busy: false, error: MESSAGES.purchaseFailed });
    }
  }

  /** The customer closed the paywall (close button, back, "Not now"). */
  dismiss() {
    if (this.state.finished) return;
    const product = this.currentProduct;
    if (product) {
      this.aborted = true;
      this.core.abortBrowserWait();
      this.core.track('purchase_cancel', this.userId, this.fields(product));
      this.core.emit('purchaseCanceled', { productIdentifier: product });
      // A request may have reached the server before it was abandoned.
      void this.core.refreshCustomer(true);
    }
    this.finish('declined');
  }

  private finish(result: PaywallUiResult) {
    if (this.state.finished) return;
    if (this.state.presented) {
      if (result === 'declined') this.core.track('paywall_decline', this.userId, this.fields());
      this.core.track('paywall_close', this.userId, this.fields());
    }
    this.set({ finished: true, busy: false });
    this.core.emit('paywallDismissed', { paywall: this.info, result });
    this.resolveDone(result);
  }
}
