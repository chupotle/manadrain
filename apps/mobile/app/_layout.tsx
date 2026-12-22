import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import {
  CatalogSyncBanner,
  resolveCatalogManifestUrl,
} from '../src/components/CatalogSyncBanner';
import {
  hasAppServices,
  initializeAppContext,
} from '../src/store/appContext';
import { useSettingsStore } from '../src/store/settingsStore';
import { useWatchlistStore } from '../src/store/watchlistStore';
import { colors, spacing, typography } from '../src/theme';

export default function RootLayout() {
  const [ready, setReady] = useState(hasAppServices());
  const [bootError, setBootError] = useState<string | null>(null);
  const syncInFlightRef = useRef(false);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);

  useEffect(() => {
    if (hasAppServices()) {
      setReady(true);
      return;
    }
    try {
      initializeAppContext();
      setReady(true);
    } catch (err) {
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

      void (async () => {
        try {
          const manifestUrl = resolveCatalogManifestUrl();
          const settingsState = useSettingsStore.getState();
          if (
            manifestUrl &&
            settingsState.catalogSyncStage === 'idle' &&
            !settingsState.sessionSkippedCatalog
          ) {
            await settingsState
              .syncCatalog(manifestUrl, { force: false, manual: false })
              .catch(() => undefined);
          }

          if (cancelled) {
            return;
          }

          const watchlistState = useWatchlistStore.getState();
          if (!watchlistState.isSyncing && watchlistState.commanders.length > 0) {
            await watchlistState.refreshStale({ force: false }).catch(() => undefined);
          }
        } catch {
          // Swallow offline/background network errors silently
        } finally {
          syncInFlightRef.current = false;
        }
      })();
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
        {bootError ? (
          <View style={styles.center}>
            <Text style={typography.heading}>ManaDrain Initialization Error</Text>
            <Text style={styles.errorText}>{bootError}</Text>
          </View>
        ) : !ready ? (
          <View style={styles.center}>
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
