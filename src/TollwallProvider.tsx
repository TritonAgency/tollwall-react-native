// <TollwallProvider>: the paywall screen (hosted page in a WebView) and the native test-store sheet.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Linking, Modal, Platform, Pressable, StyleSheet, Text, View, useColorScheme,
} from 'react-native';
import { WebView as RNWebView, type WebViewMessageEvent, type WebViewProps } from 'react-native-webview';
import { isHttps, isOnHost, type TestProduct } from './core';
import { stateScript, type PaywallSession, type PaywallState } from './paywall';
import { Tollwall } from './tollwall';

const LIGHT = { bg: '#fff9ec', card: '#ffffff', fg: '#17132b', muted: '#5c5670', accent: '#ff6b35', onAccent: '#17132b', badge: '#ffd447', scrim: 'rgba(23,19,43,0.45)' };
const DARK = { bg: '#12101f', card: '#1d1a30', fg: '#f4efe3', muted: '#b4aec6', accent: '#ff7a47', onAccent: '#17132b', badge: '#ffd447', scrim: 'rgba(0,0,0,0.6)' };
type Palette = typeof LIGHT;

/** Makes the page's first-choice host channel (`window.TollwallAndroid.postMessage`) reach React Native on both platforms. */
const BRIDGE = `(function(){if(window.ReactNativeWebView&&!window.TollwallAndroid){window.TollwallAndroid={postMessage:function(s){window.ReactNativeWebView.postMessage(typeof s==='string'?s:JSON.stringify(s));}};}})();true;`;

interface WebViewHandle { injectJavaScript(script: string): void }
// react-native-webview types its class as `WebView<P = undefined>`, whose props are `never` under
// strict TypeScript; this is the same component with usable props.
const WebView = RNWebView as unknown as React.ComponentType<WebViewProps & { ref?: React.Ref<WebViewHandle> }>;

interface Sheet { product: TestProduct; resolve: (ok: boolean) => void }

export interface TollwallProviderProps { children?: React.ReactNode }

/** Render once around your app (inside any navigation container is fine). */
export function TollwallProvider({ children }: TollwallProviderProps) {
  const [session, setSession] = useState<PaywallSession | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const scheme = useColorScheme();
  const colors = scheme === 'dark' ? DARK : LIGHT;

  useEffect(() => {
    Tollwall.attachUi({
      presentPaywall: (s) => { setSession(s); return true; },
      confirmTestPurchase: (product) => new Promise<boolean>((resolve) => setSheet({ product, resolve })),
    });
    return () => Tollwall.attachUi(null);
  }, []);

  useEffect(() => {
    if (!session) return;
    let active = true;
    void session.done.then(() => { if (active) setSession(null); });
    return () => { active = false; };
  }, [session]);

  const answerSheet = useCallback((ok: boolean) => {
    setSheet((cur) => { cur?.resolve(ok); return null; });
  }, []);

  const sheetView = sheet ? <TestSheet product={sheet.product} colors={colors} onAnswer={answerSheet} /> : null;

  return (
    <>
      {children}
      {session ? <PaywallScreen session={session} colors={colors} overlay={sheetView} onBackWithSheet={sheet ? () => answerSheet(false) : null} /> : null}
      {!session && sheet ? (
        <Modal transparent visible animationType="fade" onRequestClose={() => answerSheet(false)} statusBarTranslucent>
          {sheetView}
        </Modal>
      ) : null}
    </>
  );
}

function PaywallScreen({ session, colors, overlay, onBackWithSheet }: {
  session: PaywallSession; colors: Palette; overlay: React.ReactNode; onBackWithSheet: (() => void) | null;
}) {
  const web = useRef<WebViewHandle>(null);
  const [loadKey, setLoadKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [state, setState] = useState<PaywallState>(session.state);
  const host = Tollwall.paywallHost;

  useEffect(() => session.subscribe((s) => {
    setState(s);
    web.current?.injectJavaScript(stateScript(s));
  }), [session]);

  const onMessage = useCallback((e: WebViewMessageEvent) => session.handleMessage(e.nativeEvent.data), [session]);

  const onBack = useCallback(() => {
    if (onBackWithSheet) onBackWithSheet();
    else session.dismiss();
  }, [onBackWithSheet, session]);

  const source = useMemo(() => ({ uri: session.url }), [session]);

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : undefined}
      onRequestClose={onBack}
    >
      <View style={[styles.fill, { backgroundColor: colors.bg }]} testID="tollwall-paywall">
        {failed ? (
          <View style={styles.center}>
            <Text style={[styles.title, { color: colors.fg }]}>This page could not be loaded</Text>
            <Text style={[styles.body, { color: colors.muted }]}>Check your connection and try again.</Text>
            <Pressable accessibilityRole="button" style={[styles.button, { backgroundColor: colors.accent }]}
              onPress={() => { setFailed(false); setLoading(true); setLoadKey((k) => k + 1); }}>
              <Text style={[styles.buttonText, { color: colors.onAccent }]}>Try again</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.plain} onPress={() => session.dismiss()}>
              <Text style={[styles.plainText, { color: colors.fg }]}>Not now</Text>
            </Pressable>
          </View>
        ) : (
          <WebView
            key={loadKey}
            ref={web}
            source={source}
            style={[styles.fill, { backgroundColor: colors.bg }]}
            originWhitelist={['https://*']}
            injectedJavaScriptBeforeContentLoaded={BRIDGE}
            injectedJavaScript={BRIDGE}
            onMessage={onMessage}
            javaScriptEnabled
            domStorageEnabled
            allowFileAccess={false}
            allowsBackForwardNavigationGestures={false}
            mixedContentMode="never"
            setSupportMultipleWindows={false}
            incognito={false}
            onShouldStartLoadWithRequest={(req: { url: string }) => {
              if (req.url === 'about:blank' || isOnHost(req.url, host)) return true;
              if (isHttps(req.url)) Linking.openURL(req.url).catch(() => undefined);
              return false;
            }}
            onLoadEnd={() => {
              setLoading(false);
              if (!failed) {
                session.onPresented();
                web.current?.injectJavaScript(stateScript(session.state));
              }
            }}
            onError={() => { setFailed(true); setLoading(false); }}
            onHttpError={(e: { nativeEvent: { statusCode: number } }) => { if (e.nativeEvent.statusCode >= 400) { setFailed(true); setLoading(false); } }}
          />
        )}
        {loading && !failed ? (
          <View style={[StyleSheet.absoluteFill, styles.center, { backgroundColor: colors.bg }]} pointerEvents="none">
            <ActivityIndicator color={colors.accent} accessibilityLabel="Loading" />
          </View>
        ) : null}
        {!session.closeButton && !failed ? (
          <Pressable accessibilityRole="button" accessibilityLabel="Close" hitSlop={12}
            style={[styles.close, { backgroundColor: colors.card }]} onPress={() => session.dismiss()}>
            <Text style={[styles.closeText, { color: colors.fg }]}>✕</Text>
          </Pressable>
        ) : null}
        {state.finished ? null : overlay}
      </View>
    </Modal>
  );
}

function TestSheet({ product, colors, onAnswer }: { product: TestProduct; colors: Palette; onAnswer: (ok: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <View style={[StyleSheet.absoluteFill, styles.scrimWrap]} testID="tollwall-test-sheet">
      <Pressable style={[StyleSheet.absoluteFill, { backgroundColor: colors.scrim }]} onPress={() => onAnswer(false)} accessibilityLabel="Cancel" />
      <View style={[styles.sheet, { backgroundColor: colors.card }]}>
        <View style={[styles.badge, { backgroundColor: colors.badge }]}><Text style={styles.badgeText}>TEST</Text></View>
        <Text style={[styles.title, styles.left, { color: colors.fg }]}>Test purchase</Text>
        <Text style={[styles.product, { color: colors.fg }]}>{product.name}</Text>
        {product.priceText ? <Text style={[styles.body, styles.left, { color: colors.fg }]}>{product.priceText}</Text> : null}
        <Text style={[styles.body, styles.left, { color: colors.muted }]}>This is the TollWall test store. No real charge is made.</Text>
        <Pressable accessibilityRole="button" disabled={busy} style={[styles.button, styles.wide, { backgroundColor: colors.accent, opacity: busy ? 0.6 : 1 }]}
          onPress={() => { setBusy(true); onAnswer(true); }}>
          <Text style={[styles.buttonText, { color: colors.onAccent }]}>Simulate purchase</Text>
        </Pressable>
        <Pressable accessibilityRole="button" disabled={busy} style={[styles.plain, styles.wide]} onPress={() => onAnswer(false)}>
          <Text style={[styles.plainText, { color: colors.fg }]}>Cancel</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28 },
  title: { fontSize: 20, fontWeight: '700', textAlign: 'center' },
  left: { textAlign: 'left', alignSelf: 'stretch' },
  body: { fontSize: 15, marginTop: 10, textAlign: 'center', lineHeight: 21 },
  product: { fontSize: 17, fontWeight: '600', marginTop: 14, alignSelf: 'stretch' },
  button: { marginTop: 28, borderRadius: 999, paddingVertical: 14, paddingHorizontal: 28, alignItems: 'center' },
  buttonText: { fontSize: 16, fontWeight: '700' },
  plain: { marginTop: 8, paddingVertical: 12, paddingHorizontal: 28, alignItems: 'center' },
  plainText: { fontSize: 16, fontWeight: '600' },
  wide: { alignSelf: 'stretch' },
  close: { position: 'absolute', top: Platform.OS === 'ios' ? 14 : 36, right: 14, width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  closeText: { fontSize: 18, fontWeight: '600' },
  scrimWrap: { justifyContent: 'flex-end' },
  sheet: { borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 24, paddingBottom: 40 },
  badge: { alignSelf: 'flex-start', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3, marginBottom: 12 },
  badgeText: { fontSize: 12, fontWeight: '800', color: '#17132b', letterSpacing: 1 },
});
