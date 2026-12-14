# Changelog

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
