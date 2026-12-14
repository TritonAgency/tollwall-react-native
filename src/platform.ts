// React Native and optional Expo modules. Each optional module is required directly inside a
// try block: that is the form Metro treats as an optional dependency, so apps without it still bundle.
import { Linking, Platform } from 'react-native';

/* eslint-disable @typescript-eslint/no-var-requires */
let browser: any | undefined;
function webBrowser(): any | null {
  if (browser === undefined) {
    try { browser = require('expo-web-browser') || null; } catch { browser = null; }
  }
  return browser;
}

let application: any | undefined;
export function expoApplication(): { applicationId?: string | null; nativeApplicationVersion?: string | null } | null {
  if (application === undefined) {
    try { application = require('expo-application') || null; } catch { application = null; }
  }
  return application;
}

function expoCrypto(): any | null {
  try { return require('expo-crypto') || null; } catch { return null; }
}

function getRandomValuesPolyfill(): any | null {
  try { require('react-native-get-random-values'); return (globalThis as any).crypto || null; } catch { return null; }
}

/** 16 random bytes from a CSPRNG. Anonymous customer ids must be unguessable. */
export function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  const g = (globalThis as any).crypto;
  if (g && typeof g.getRandomValues === 'function') { g.getRandomValues(out); return out; }
  const ec = expoCrypto();
  if (ec && typeof ec.getRandomValues === 'function') { ec.getRandomValues(out); return out; }
  const polyfill = getRandomValuesPolyfill();
  if (polyfill && typeof polyfill.getRandomValues === 'function') { polyfill.getRandomValues(out); return out; }
  throw new Error('[Tollwall] No secure random number generator. Install expo-crypto (Expo) or react-native-get-random-values (bare React Native).');
}

export function uuid(): string {
  const b = randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function locale(): { locale: string | null; country: string | null } {
  try {
    const l = Intl.DateTimeFormat().resolvedOptions().locale || null;
    const m = l ? /[-_]([A-Za-z]{2})(?:[-_]|$)/.exec(l) : null;
    return { locale: l, country: m ? m[1].toUpperCase() : null };
  } catch {
    return { locale: null, country: null };
  }
}

/**
 * Opens a checkout or manage page. With expo-web-browser: an auth session that ends on the return
 * link (or a Custom Tab / SFSafariViewController); otherwise the system browser.
 */
export async function openBrowser(url: string, returnUrl: string | null): Promise<{ url?: string | null; closed?: boolean }> {
  const wb = webBrowser();
  if (wb) {
    if (returnUrl && typeof wb.openAuthSessionAsync === 'function') {
      const r = await wb.openAuthSessionAsync(url, returnUrl);
      return { url: r && r.type === 'success' ? r.url : null, closed: true };
    }
    if (typeof wb.openBrowserAsync === 'function') {
      const r = await wb.openBrowserAsync(url);
      return { closed: !!r && (r.type === 'cancel' || r.type === 'dismiss') };
    }
  }
  await Linking.openURL(url);
  return {};
}

export function openExternal(url: string) {
  Linking.openURL(url).catch(() => undefined);
}

export const platformOS: string = Platform.OS;
