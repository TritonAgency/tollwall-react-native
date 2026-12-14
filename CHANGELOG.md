# Changelog

## 0.2.0 (2026-12-14)

- `Tollwall.onEvent(listener)`: the client event hook. Every analytics event (`placement_registered`,
  `paywall_open`, `paywall_close`, `paywall_decline`, `holdout`, `purchase_start`, `purchase_cancel`,
  `purchase_fail`, `purchase_complete`, `restore`) and the client-only `entitlements_changed`, as
  `{ name, properties }` with flat properties (`placement`, `paywall_id`, `variant_id`, `rule_id`,
  `product_identifier`, `environment`, `entitlements`). Listeners that throw are ignored.
- `clarityListener(Clarity)`: forwards events to Microsoft Clarity (`tollwall_<key>` custom tags, then the
  `tollwall_<name>` custom event). No dependency on the Clarity SDK.

## 0.1.1 (2026-12-14)

- Google Play purchases use the product's `play_store_product_id` from the configuration.
  `storeProductIds` still wins when set; products without one still fall back to the TollWall identifier.
- A store purchase started from a paywall sends `paywall_id`, `placement` and `variant_id` on
  `POST /v1/sdk/receipts`, like the web checkout. Restores and unsolicited purchases send none.
- The example app reads its key from `EXPO_PUBLIC_TOLLWALL_KEY` (placeholder by default).

## 0.1.0 (2026-12-14)

First release.

- `Tollwall.configure`, `register`, `customerInfo`, `hasEntitlement`, `identify`, `setAttributes`,
  `reset`, `purchase`, `restore`, `manageSubscriptionsUrl`, `openManageSubscriptions`,
  `handleDeepLink`, `addListener`.
- `<TollwallProvider>`: hosted paywall in `react-native-webview`, native test-store sheet, error screen
  with "Try again" and "Not now".
- Hooks: `useEntitlement`, `usePlacement`, `useCustomerInfo`, `useTollwall`.
- On-device placement evaluation, tested against the shared TollWall fixtures.
- Cached configuration (ETag), customer (5 minutes, 3-day offline grace) and anonymous id in
  AsyncStorage; batched, persisted analytics events.
- Signed user ids (`userSignature`, `userSignatureProvider`).
- Stripe web checkout through `expo-web-browser` (or the system browser) with the return deep link.
- Beta: Google Play and App Store purchases through `createExpoIapStore` (expo-iap or react-native-iap).
