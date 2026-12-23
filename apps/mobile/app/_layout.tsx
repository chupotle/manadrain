import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppErrorBoundary } from '../src/components/AppErrorBoundary';
import {
  CatalogSyncBanner,
  resolveCatalogManifestUrl,
} from '../src/components/CatalogSyncBanner';
import { ManaDrainIcon } from '../src/components/ManaDrainIcon';
import {
  installGlobalErrorHandlers,
  logBreadcrumb,
  logError,
} from '../src/diagnostics';
import { runRootBackgroundSync } from '../src/services/backgroundSync';
import {
  hasAppServices,
  initializeAppContext,
} from '../src/store/appContext';
import { colors, spacing, typography } from '../src/theme';

export default function RootLayout() {
  const [ready, setReady] = useState(hasAppServices());
  const [bootError, setBootError] = useState<string | null>(null);
  const syncInFlightRef = useRef(false);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);

  useEffect(() => {
    installGlobalErrorHandlers();
  }, []);

  useEffect(() => {
    if (hasAppServices()) {
      setReady(true);
      return;
    }
    try {
      initializeAppContext();
      logBreadcrumb('AppBoot', 'Offline app context initialized');
      setReady(true);
    } catch (err) {
      logError('AppBoot', err, undefined, { fatal: true });
      setBootError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    if (!ready) {
      return;
    }

    let cancelled = false;

    const runBackgroundSync = () => {
      if (cancelled || syncInFlightRef.current || !hasAppServices()) {
        return;
      }
      syncInFlightRef.current = true;

      void runRootBackgroundSync({
        manifestUrl: resolveCatalogManifestUrl(),
        isCancelled: () => cancelled,
      }).finally(() => {
        syncInFlightRef.current = false;
      });
    };

    // Initial non-blocking background sync on startup
    runBackgroundSync();

    // Re-check when app returns to the foreground
    const subscription = AppState.addEventListener('change', (nextState) => {
      const prevState = appStateRef.current;
      appStateRef.current = nextState;
      if (prevState !== 'active' && nextState === 'active') {
        runBackgroundSync();
      }
    });

    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [ready]);

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <StatusBar style="light" backgroundColor={colors.bg} />
        <AppErrorBoundary>
          {bootError ? (
            <View style={styles.center}>
              <ManaDrainIcon size={56} framed accessibilityLabel="ManaDrain" />
              <Text style={typography.heading}>ManaDrain Initialization Error</Text>
              <Text style={styles.errorText}>{bootError}</Text>
            </View>
          ) : !ready ? (
            <View style={styles.center}>
              <ManaDrainIcon size={76} animated accessibilityLabel="ManaDrain" />
              <Text style={typography.title}>ManaDrain</Text>
              <Text style={typography.caption}>Initializing offline catalog...</Text>
            </View>
          ) : (
            <View style={styles.root}>
              <Stack
                screenOptions={{
                  headerShown: false,
                  contentStyle: { backgroundColor: colors.bg },
                }}
              >
                <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
              </Stack>
              <CatalogSyncBanner />
            </View>
          )}
        </AppErrorBoundary>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing.xl,
    backgroundColor: colors.bg,
    gap: spacing.sm,
  },
  errorText: {
    ...typography.caption,
    color: colors.danger,
    textAlign: 'center',
  },
});
