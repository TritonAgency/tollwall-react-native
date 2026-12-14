// React hooks over the `Tollwall` object.
import { useCallback, useSyncExternalStore } from 'react';
import { Tollwall } from './tollwall';
import type { CustomerInfo, Params, RegisterResult } from './types';

const subscribe = (fn: () => void) => Tollwall.subscribeCustomerInfo(fn);
const snapshot = () => Tollwall.currentCustomerInfo;

/** The cached CustomerInfo; re-renders when it changes. Null until the first read. */
export function useCustomerInfo(): CustomerInfo | null {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Whether the customer has the entitlement right now (from the cache; re-renders on changes). */
export function useEntitlement(identifier: string): boolean {
  useCustomerInfo();
  return Tollwall.hasEntitlement(identifier);
}

/**
 * A function that runs `onFeature` behind `placement`:
 * `const exportPdf = usePlacement('export_pdf'); <Button onPress={() => exportPdf(save)} />`.
 */
export function usePlacement(placement: string, params?: Params): (onFeature?: () => void) => Promise<RegisterResult> {
  const key = params ? JSON.stringify(params) : '';
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useCallback((onFeature?: () => void) => Tollwall.register(placement, params || {}, onFeature), [placement, key]);
}

/** The `Tollwall` object plus the current CustomerInfo, for components. */
export function useTollwall() {
  const customerInfo = useCustomerInfo();
  return { Tollwall, customerInfo, isConfigured: Tollwall.isConfigured, appUserId: Tollwall.appUserId };
}
