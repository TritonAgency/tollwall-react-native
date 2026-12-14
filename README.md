# TollWall React Native SDK

Paywalls and entitlements for React Native and Expo apps, powered by [TollWall](https://tollwall.com).
You define products, paywalls and placements in the TollWall dashboard. The app wraps each paid feature
in one call, and TollWall decides whether to show a paywall, takes the purchase, and tells you what each
customer owns.

- TypeScript, React Native 0.72+ and Expo; works in Expo Go (no native code of its own)
- Decides on-device from a cached configuration: instant, and it works offline
- Fails open: if TollWall was never reachable, the feature runs
- Hosted paywall in a WebView, follows the system dark mode
- Built-in test store for development, Stripe web checkout in an in-app browser
- Optional Google Play and App Store purchases through [expo-iap](https://github.com/hyodotdev/openiap/tree/main/libraries/expo-iap) or [react-native-iap](https://github.com/hyochan/react-native-iap)
- Hooks: `useEntitlement`, `usePlacement`, `useCustomerInfo`, `useTollwall`
- MIT licensed

## Install

Until the package is on npm, install it from GitHub (npm builds it on install):

```sh
# Expo
npx expo install react-native-webview @react-native-async-storage/async-storage expo-crypto expo-web-browser
npm install github:TritonAgency/tollwall-react-native#v0.2.0

# Bare React Native
npm install react-native-webview @react-native-async-storage/async-storage react-native-get-random-values
npm install github:TritonAgency/tollwall-react-native#v0.2.0
cd ios && pod install
```

Once it is published to npm (not yet; see [Publishing](#publishing-maintainers)): `npm install @tollwall/react-native`.

What each dependency is for:

| Package | Why | Needed |
|---|---|---|
| `react-native-webview` | shows the hosted paywall | always |
| `@react-native-async-storage/async-storage` | caches the configuration, the customer and queued events | always |
| `expo-crypto` or `react-native-get-random-values` | a secure random source for anonymous customer ids (React Native has none built in) | one of them |
| `expo-web-browser` | opens Stripe checkout and the manage page in an in-app browser that returns to your app | recommended; without it the system browser opens |
| `expo-application` | reads your app version and bundle id for rules and analytics | optional |
| `expo-iap` or `react-native-iap` | Google Play and App Store purchases | only for store purchases |

No config plugin is needed: the SDK has no native code of its own. Store purchases need a development
build (not Expo Go), because the store libraries are native modules.

## Quickstart

```tsx
import { Tollwall, TollwallProvider, useEntitlement, usePlacement } from '@tollwall/react-native';

Tollwall.configure({
  apiKey: 'tw_pk_test_...',            // the project's public SDK key
  returnUrl: 'myapp://tollwall',       // where web checkout returns (see below)
});

export default function App() {
  return (
    <TollwallProvider>
      <Home />
    </TollwallProvider>
  );
}

function Home() {
  const isPro = useEntitlement('pro');
  const exportPdf = usePlacement('export_pdf');
  return (
    <>
      <Text>{isPro ? 'Pro' : 'Free'}</Text>
      <Button title="Export PDF" onPress={() => exportPdf(() => saveThePdf())} />
    </>
  );
}
```

`<TollwallProvider>` draws the paywall and the test-store sheet. Render it once, around your app.

Without hooks:

```ts
const result = await Tollwall.register('export_pdf', { pages: 12 }, () => saveThePdf());
// result.outcome: 'allowed' | 'holdout' | 'purchased' | 'restored' | 'declined' | 'error'
// result.featureRan: whether saveThePdf() ran

if (Tollwall.hasEntitlement('pro')) { /* from the cache, synchronous */ }
const info = await Tollwall.customerInfo();               // { active_entitlements, entitlements, purchases, ... }
```

Sign in, sign out, restore, manage:

```ts
await Tollwall.identify('user_123', { plan: 'team' }, { userSignature }); // the anonymous customer's purchases move over
await Tollwall.reset();                                                   // sign out: a new anonymous customer
await Tollwall.restore();
await Tollwall.openManageSubscriptions();                                 // the customer's subscription page
```

### Customer ids and user signatures

A public key ships inside the app, so anyone can extract it: with a key alone, the `appUserId` is the
only credential. Use ids that cannot be guessed, or sign them.

- Anonymous ids (`$tw_anon:<uuid>`, made by the SDK) are unguessable and need nothing.
- Do not use emails, usernames or sequential numbers as `appUserId` unless you sign them.
- A **user signature** is `hex(HMAC-SHA256(signing secret, appUserId))`. **Your server** computes it
  (the signing secret comes from the TollWall dashboard) and hands it to the app after sign-in. Never
  compute it in the app.

```ts
await Tollwall.identify('user_123', {}, { userSignature: signatureFromYourServer });
// or let the SDK ask when it needs one (the answer is remembered):
Tollwall.configure({ apiKey, userSignatureProvider: (appUserId) => myApi.tollwallSignature(appUserId) });
```

The SDK sends the signature as `X-Tollwall-User-Signature` with every request for that customer. When a
project requires signatures and one is missing or wrong, the SDK keeps working from its cache (cached
entitlements are never wiped), logs one warning, and calls that need the server reject with a
`UserSignatureError`.

### Return deep link (web checkout)

Products sold through Stripe open checkout in a browser that returns to your app. Add the link (for
example `myapp://tollwall`) as an allowed return URL prefix in the TollWall dashboard, pass it as
`returnUrl`, and give your app that URL scheme (Expo: `"scheme": "myapp"` in `app.json`). The SDK
listens to `Linking` itself; if you handle links yourself, pass them on with
`Tollwall.handleDeepLink(url)` (returns `true` when the link was TollWall's). Without a return URL the
SDK re-reads the customer when the app comes back to the foreground.

### Google Play and App Store

```ts
import * as ExpoIap from 'expo-iap';            // or: import * as RNIap from 'react-native-iap'
import { Tollwall, createExpoIapStore } from '@tollwall/react-native';

Tollwall.configure({
  apiKey: 'tw_pk_live_...',
  store: createExpoIapStore(ExpoIap),
  storeProductIds: { pro_monthly: 'pro.monthly' },   // only where the store id differs from the TollWall identifier
});
```

A product is bought through the device's store when its `stores` (from the TollWall configuration)
include `play_store` (Android) or `app_store` (iOS) and a store adapter is configured; otherwise through
Stripe or the test store. The purchase is sent to TollWall (`POST /v1/sdk/receipts`: the Play purchase
token, or the App Store signed transaction), then finished in the store. `restore()` first sends the
store's current purchases, then asks TollWall to re-read them. Purchases that arrive outside a purchase
call (renewals, offer codes, an interrupted purchase) are sent too.

Store product ids come from the configuration: `app_store_product_id` (App Store) and
`play_store_product_id` (Google Play). An entry in `storeProductIds` wins when you set one; a product
without a store id falls back to its TollWall identifier (projects set up before the API had
`play_store_product_id`).

A purchase started from a paywall sends its `paywall_id`, `placement` and `variant_id` with the
receipt, like the web checkout, so store purchases count toward paywall and experiment results.
Restores and purchases that arrive on their own send none.

Google Play and App Store support is **beta** and has been tested with fakes only, not against the
stores.

## API reference

Everything is on the `Tollwall` object.

| Call | What it does |
|---|---|
| `configure(options)` | Sets the SDK up. Returns at once; caches load and refresh in the background. |
| `register(placement, params?, onFeature?)` | The gate. Runs `onFeature` or shows the paywall. Resolves with `{ outcome, featureRan, placement, paywallId?, variantId?, error? }`. |
| `customerInfo({ forceRefresh })` | The customer's entitlements and purchases. Cached for 5 minutes; the cache is used when offline. |
| `currentCustomerInfo` | The cached `CustomerInfo`, or `null`. |
| `hasEntitlement(identifier)` | From the cache. Stays true offline until the cached expiry plus a 3-day grace. |
| `identify(appUserId, attributes?, { userSignature? })` | Switches to a signed-in customer. An anonymous customer's purchases move to it. |
| `setAttributes(attributes)` | Customer attributes (`user.<key>` in rules). String, number or boolean; `null` deletes a key. |
| `reset()` | Signs out: a new anonymous customer. |
| `purchase(productIdentifier)` | Buys outside a paywall. Resolves `{ outcome: 'purchased' \| 'canceled' \| 'pending', customerInfo }`. |
| `restore()` | Re-reads the customer's purchases from the stores. |
| `manageSubscriptionsUrl()` | A fresh, short-lived link to the customer's subscription page. Open it right away. |
| `openManageSubscriptions()` | Fetches that link and opens it in an in-app browser. |
| `handleDeepLink(url)` | Handles the web checkout return link (automatic through `Linking`). |
| `addListener(event, fn)` | `customerInfoUpdated`, `paywallPresented`, `paywallDismissed`, `purchaseStarted`, `purchaseCompleted`, `purchaseCanceled`, `purchaseFailed`, `restoreCompleted`. Returns an unsubscribe function. |
| `onEvent(listener)` | Every analytics event as `{ name, properties }`, for your own analytics (below). Returns an unsubscribe function. |
| `isConfigured`, `appUserId`, `SDK_VERSION` | |

Hooks: `useEntitlement(id)` (boolean, re-renders on changes), `usePlacement(name, params?)` (a function
that takes `onFeature` and calls `register`), `useCustomerInfo()`, `useTollwall()`
(`{ Tollwall, customerInfo, isConfigured, appUserId }`).

Options: `apiKey`, `appUserId`, `userSignature`, `userSignatureProvider`, `attributes`, `returnUrl`,
`store`, `storeProductIds`, `appVersion`, `logLevel` (`'warn'`), `customerInfoStalenessMs` (5 min),
`configStalenessMs` (5 min), `offlineGraceMs` (3 days), `requestTimeoutMs` (5 s), `apiOrigin`,
`paywallHost`.

Errors are `TollwallError` (`code`: an API error code such as `product_not_found`, or `network`,
`timeout`, `not_configured`, `no_provider`); `UserSignatureError` (`user_signature_required`,
`invalid_user_signature`) is the subclass for signature problems.

### Use your own analytics

`Tollwall.onEvent(listener)` hands you every TollWall event on the device, synchronously after the
SDK handled it. A listener that throws is ignored; it never blocks a paywall or a purchase.

```ts
const off = Tollwall.onEvent(({ name, properties }) => {
  myAnalytics.track('tollwall_' + name, properties);
});
```

Names: `placement_registered`, `paywall_open`, `paywall_close`, `paywall_decline`, `holdout`,
`purchase_start`, `purchase_cancel`, `purchase_fail`, `purchase_complete`, `restore`, and
`entitlements_changed` (the active entitlements changed since the SDK last saw them; not fired for the
first load). Properties are flat and absent when unknown: `placement`, `paywall_id`, `variant_id`,
`rule_id`, `product_identifier`, `environment` (`test` or `live`), and `entitlements` (comma-separated
active ids) on `entitlements_changed`, `purchase_complete` and `restore`. No user id.

Microsoft Clarity: pass the Clarity module (TollWall does not depend on it). Each property becomes the
custom tag `tollwall_<key>`, then the custom event `tollwall_<name>` is sent.

```ts
import * as Clarity from '@microsoft/react-native-clarity';
import { Tollwall, clarityListener } from '@tollwall/react-native';

Tollwall.onEvent(clarityListener(Clarity));
```

### What `register` decides

1. The placement is evaluated on the device against the cached project configuration, the customer's
   active entitlements, `params`, the customer attributes and the device (`platform`, `app_version`,
   `sdk_version`, `locale`, `country`). The algorithm is the same in every TollWall SDK and is tested
   against the shared fixtures in `test/fixtures/placements.json`.
2. No matching rule, an unknown placement or a holdout: the feature runs.
3. A matching rule with a paywall: the paywall opens. A purchase or restore that grants an entitlement
   closes it and runs the feature. Closing it runs the feature only when the paywall is not gated.
4. No configuration at all (first start with no network): the feature runs. The SDK never locks a
   customer out because TollWall cannot be reached.
5. The paywall page fails to load: a native error screen offers "Try again" and "Not now". It never
   grants a gated feature.
6. No `<TollwallProvider>` is mounted: the paywall cannot be shown, the gated feature does not run, and
   the result is `{ outcome: 'error', error.code: 'no_provider' }`.

When the cached customer is older than five minutes and the decision would be a paywall, the SDK
re-reads the customer first, so someone who bought on another device is not asked again.

## How the paywall works

- The page is `https://pay.tollwall.com/p/<paywall>?pk=…&user=…&embed=webview&placement=…&return_url=…`
  in a `react-native-webview`. Navigation is locked to `pay.tollwall.com`; other https links open
  outside the app.
- The SDK defines `window.TollwallAndroid.postMessage` before the page loads (on both platforms), so the
  page's messages (`ready`, `purchase`, `restore`, `close`, `open_url`) reach the app; the SDK answers
  with `window.tollwall.receive({ type: "state", purchasing, error })`.
- Test keys (`tw_pk_test_…`) buy through the built-in test store: a native sheet, clearly labeled TEST,
  with "Simulate purchase" and "Cancel". No real charge is ever made.
- Analytics events (`placement_registered`, `paywall_open`, `paywall_close`, `paywall_decline`, `holdout`,
  `purchase_start`, `purchase_cancel`, `purchase_fail`, `purchase_complete`, `restore`) are batched,
  persisted and sent in the background (at most 200 queued, 7 days; params over 1 kB are left out;
  events the server drops at a daily cap are never sent again).
- Storage: AsyncStorage keys `tollwall:<key suffix>:*` (configuration with its ETag, the customer, the
  anonymous id, queued events).

## Example app

`example/` is an Expo app (SDK 58). It uses the SDK source from this repository through
`metro.config.js`. It reads your project's public **test** key (`tw_pk_test_…`, from the dashboard;
test store only) from `EXPO_PUBLIC_TOLLWALL_KEY` at build time; no key is embedded in the repository.
Without it the app runs on the placeholder `tw_pk_test_REPLACE_ME`: the SDK fails open and the paywall
does not load. The project needs a `premium_feature` placement and a paywall.

```sh
cd example && npm install
export EXPO_PUBLIC_TOLLWALL_KEY=tw_pk_test_...   # or put it in example/.env.local (git-ignored)
npx expo start                      # Expo Go
npx expo run:android                # or a native build
```

## Verified on device

Version 0.1.0, exercised by hand (adb-driven) with the example app's release APK (Expo SDK 58,
React Native 0.88, react-native-webview 14) on an Android 16 (API 36) emulator, 1080x2400, against the
live TollWall test environment (a scratch project with a gated paywall and one test-store product).
Screenshots are in [`docs/screenshots/`](docs/screenshots/).

- Fresh anonymous customer, `usePlacement('premium_feature')`: the hosted paywall opens in the WebView
  (light and dark); the page's `purchase` message reaches the app through the bridge.
- Native TEST sheet, "Simulate purchase": the paywall closes, the feature runs, `useEntitlement('pro')`
  turns true. The API confirmed the customer: `active_entitlements: ["pro"]`, one active `test`
  purchase.
- Pressing the gate again runs the feature without a paywall.
- "Manage subscription": `manage-session` answered and the page opened in a Custom Tab (through
  expo-web-browser), showing the active test subscription.
- Sign out, dark mode: sheet "Cancel" returns to the paywall; the close button closes it, and the
  gated feature does not run (`declined`).
- After buying, airplane mode, force stop and relaunch: still entitled from the cache; the gate runs the
  feature.
- The bundle builds without `expo-application` and `react-native-get-random-values` installed (the
  optional-module path); anonymous ids come from `expo-crypto`.

Not exercised on a device: Stripe checkout and the return deep link (the scratch project has no Stripe
key), Google Play and App Store purchases (unit tests with fakes only), signed user ids (unit tests
only), the paywall load-error screen, iOS (no Mac on the build host).

![Paywall, light](docs/screenshots/02-paywall-light.png)
![Test purchase sheet](docs/screenshots/03-test-sheet.png)
![Purchased, feature ran](docs/screenshots/04-purchased-feature-ran.png)
![Paywall, dark](docs/screenshots/06-paywall-dark.png)

## Development

```sh
npm install
npm run check      # typecheck, tests, build, npm pack --dry-run
```

## Publishing (maintainers)

Pushing a `v*` tag publishes the package from CI (`.github/workflows/publish.yml`), with an npm
provenance statement. The tag must equal `v` + the `version` in `package.json`; a version that is
already on npm is skipped. The workflow can also be run by hand for an existing tag.

It authenticates with npm trusted publishing (OIDC, no secret) when this repo and `publish.yml` are set
as the package's trusted publisher on npmjs.com, and otherwise with the repo secret `NPM_TOKEN` (an npm
granular token with publish rights on `@tollwall/react-native`).

`prepare` builds `lib/` first; `npm pack --dry-run` shows what goes into the package (`lib/` with
source maps, `src/`, README, LICENSE, CHANGELOG; no tests).

## License

[MIT](LICENSE). Copyright (c) 2026 Triton Agency.
