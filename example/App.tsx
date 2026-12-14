import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { Alert, Pressable, ScrollView, StyleSheet, Text, View, useColorScheme } from 'react-native';
import { Tollwall, TollwallProvider, useEntitlement, usePlacement, useTollwall } from '@tollwall/react-native';

// Your project's public TEST key (test store only, no real charges), read at build time:
//   EXPO_PUBLIC_TOLLWALL_KEY=tw_pk_test_... npx expo start
// Without it the app runs on a placeholder: the SDK fails open and the paywall cannot load.
Tollwall.configure({
  apiKey: process.env.EXPO_PUBLIC_TOLLWALL_KEY || 'tw_pk_test_REPLACE_ME',
  returnUrl: 'tollwallrn://tollwall',
  logLevel: 'info',
});

export default function App() {
  return (
    <TollwallProvider>
      <Home />
    </TollwallProvider>
  );
}

function Home() {
  const dark = useColorScheme() === 'dark';
  const c = dark ? { bg: '#12101f', card: '#1d1a30', fg: '#f4efe3', muted: '#b4aec6' } : { bg: '#fff9ec', card: '#ffffff', fg: '#17132b', muted: '#5c5670' };
  const { customerInfo, appUserId } = useTollwall();
  const isPro = useEntitlement('pro');
  const premium = usePlacement('premium_feature');
  const [ran, setRan] = useState(0);
  const [log, setLog] = useState<string[]>([]);

  useEffect(() => {
    const add = (s: string) => setLog((l) => [s, ...l].slice(0, 8));
    const offs = [
      Tollwall.addListener('paywallPresented', (p) => add('paywall shown: ' + p.placement)),
      Tollwall.addListener('purchaseCompleted', (p) => add('purchased: ' + p.productIdentifier)),
      Tollwall.addListener('purchaseCanceled', (p) => add('canceled: ' + p.productIdentifier)),
      Tollwall.addListener('paywallDismissed', (p) => add('paywall closed: ' + p.result)),
    ];
    return () => offs.forEach((off) => off());
  }, []);

  const button = (label: string, onPress: () => void, testID: string, primary = false) => (
    <Pressable testID={testID} accessibilityRole="button" onPress={onPress}
      style={[styles.button, { backgroundColor: primary ? '#ff6b35' : c.card, borderColor: c.fg }]}>
      <Text style={[styles.buttonText, { color: primary ? '#17132b' : c.fg }]}>{label}</Text>
    </Pressable>
  );

  return (
    <ScrollView style={{ backgroundColor: c.bg }} contentContainerStyle={styles.page}>
      <StatusBar style={dark ? 'light' : 'dark'} />
      <Text style={[styles.h1, { color: c.fg }]}>TollWall React Native example</Text>
      <View style={[styles.card, { backgroundColor: c.card, borderColor: c.fg }]}>
        <Text style={[styles.label, { color: c.muted }]}>STATUS</Text>
        <Text testID="status" style={[styles.status, { color: c.fg }]}>{isPro ? 'Pro: active' : 'Free'}</Text>
        <Text style={[styles.small, { color: c.muted }]} numberOfLines={1}>Customer: {appUserId || '…'}</Text>
        <Text style={[styles.small, { color: c.muted }]}>Active: {customerInfo ? customerInfo.active_entitlements.join(', ') || 'none' : 'loading'}</Text>
      </View>
      {button('Premium feature', () => { void premium(() => setRan((n) => n + 1)); }, 'premium', true)}
      {ran > 0 ? <Text testID="ran" style={[styles.ran, { color: c.fg }]}>Premium feature ran ({ran})</Text> : null}
      {button('Restore purchases', () => { Tollwall.restore().then((i) => Alert.alert('Restored', i.active_entitlements.join(', ') || 'Nothing to restore'), (e) => Alert.alert('Restore failed', e.message)); }, 'restore')}
      {button('Manage subscription', () => { Tollwall.openManageSubscriptions().catch((e) => Alert.alert('Manage', e.message)); }, 'manage')}
      {button('Sign out (new anonymous customer)', () => { void Tollwall.reset(); }, 'reset')}
      <Text style={[styles.label, { color: c.muted, marginTop: 24 }]}>EVENTS</Text>
      {log.map((l, i) => <Text key={i} style={[styles.small, { color: c.fg }]}>{l}</Text>)}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 24, paddingTop: 64 },
  h1: { fontSize: 24, fontWeight: '800', marginBottom: 20 },
  card: { borderWidth: 1.5, borderRadius: 14, padding: 16, marginBottom: 20 },
  label: { fontSize: 12, fontWeight: '700', letterSpacing: 1 },
  status: { fontSize: 22, fontWeight: '700', marginVertical: 6 },
  small: { fontSize: 13, marginTop: 2 },
  button: { borderWidth: 1.5, borderRadius: 999, paddingVertical: 14, alignItems: 'center', marginBottom: 12 },
  buttonText: { fontSize: 16, fontWeight: '700' },
  ran: { fontSize: 15, fontWeight: '600', marginBottom: 12, textAlign: 'center' },
});
