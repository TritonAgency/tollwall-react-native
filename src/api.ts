// Minimal client for the TollWall SDK API (/v1/sdk/*).
import { TollwallError, UserSignatureError } from './types';

export type FetchLike = (url: string, init: {
  method: string; headers: Record<string, string>; body?: string; signal?: unknown;
}) => Promise<{ status: number; ok: boolean; headers: { get(name: string): string | null }; text(): Promise<string> }>;

export interface ApiResponse<T> { status: number; data: T | null; etag: string | null }

export interface Api {
  request<T>(method: 'GET' | 'POST', path: string, body?: unknown, opts?: { etag?: string | null; signature?: string | null }): Promise<ApiResponse<T>>;
}

export const SIGNATURE_CODES = ['invalid_user_signature', 'user_signature_required'];

export function createApi(
  origin: string, apiKey: string, headers: Record<string, string>, fetchImpl: FetchLike, timeoutMs: number,
): Api {
  return {
    async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, opts: { etag?: string | null; signature?: string | null } = {}) {
      const h: Record<string, string> = { Authorization: 'Bearer ' + apiKey, Accept: 'application/json', ...headers };
      if (body !== undefined) h['Content-Type'] = 'application/json';
      if (opts.etag) h['If-None-Match'] = opts.etag;
      if (opts.signature) h['X-Tollwall-User-Signature'] = opts.signature;
      const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; ctl?.abort(); }, timeoutMs);
      let res;
      let text = '';
      try {
        res = await fetchImpl(origin + '/v1/sdk' + path, {
          method, headers: h, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl?.signal,
        });
        text = res.status === 304 ? '' : await res.text();
      } catch {
        throw new TollwallError(timedOut ? 'timeout' : 'network', timedOut ? 'TollWall request timed out' : 'TollWall could not be reached');
      } finally {
        clearTimeout(timer);
      }
      const etag = res.headers.get('ETag') || res.headers.get('etag');
      if (res.status === 304) return { status: 304, data: null, etag };
      let json: unknown = null;
      try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
      if (!res.ok) {
        const err = (json as { error?: { code?: string; message?: string } } | null)?.error;
        const code = (err && err.code) || 'http_' + res.status;
        const message = (err && err.message) || 'TollWall request failed (' + res.status + ')';
        throw SIGNATURE_CODES.includes(code) ? new UserSignatureError(code, message, res.status) : new TollwallError(code, message, res.status);
      }
      return { status: res.status, data: json as T, etag };
    },
  };
}

/** Network-level failure (offline, timeout): the SDK keeps working from its cache. */
export const isOffline = (e: unknown) => e instanceof TollwallError && (e.code === 'network' || e.code === 'timeout');
export const isSignatureError = (e: unknown) => e instanceof TollwallError && SIGNATURE_CODES.includes(e.code);
/** A 4xx other than 429: retrying the same request would be refused again. */
export const isFinalRejection = (e: unknown) => e instanceof TollwallError && e.status >= 400 && e.status < 500 && e.status !== 429;
