import { Stack } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppErrorBoundary } from '../src/components/common/AppErrorBoundary';
import {
  CatalogSyncBanner,
  resolveCatalogManifestUrl,
} from '../src/components/common/CatalogSyncBanner';
import { ManaDrainIcon } from '../src/components/common/ManaDrainIcon';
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
import { ThemeProvider, useTheme } from '../src/theme';

function RootContent({
  ready,
  bootError,
}: {
  ready: boolean;
  bootError: string | null;
}) {
  const { scheme, tokens } = useTheme();

  return (
    <AppErrorBoundary>
      {bootError ? (
        <View
          style={[
            styles.center,
            { backgroundColor: scheme.surface, padding: tokens.space.xl, gap: tokens.space.sm },
          ]}
        >
          <ManaDrainIcon size={56} framed accessibilityLabel="ManaDrain" />
          <Text style={[tokens.typeScale.titleMedium, { color: scheme.onSurface }]}>
            ManaDrain Initialization Error
          </Text>
          <Text
            style={[
              tokens.typeScale.bodySmall,
              { color: scheme.error, textAlign: 'center' },
            ]}
          >
            {bootError}
          </Text>
        </View>
      ) : !ready ? (
        <View
          style={[
            styles.center,
            { backgroundColor: scheme.surface, padding: tokens.space.xl, gap: tokens.space.sm },
          ]}
        >
          <ManaDrainIcon size={76} animated accessibilityLabel="ManaDrain" />
          <Text style={[tokens.typeScale.titleLarge, { color: scheme.onSurface }]}>
            ManaDrain
          </Text>
          <Text
            style={[
              tokens.typeScale.bodySmall,
              { color: scheme.onSurfaceVariant },
            ]}
          >
            Initializing offline catalog...
          </Text>
        </View>
      ) : (
        <View style={[styles.root, { backgroundColor: scheme.surface }]}>
          <Stack
            screenOptions={{
              headerShown: false,
              contentStyle: { backgroundColor: scheme.surface },
            }}
          >
            <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          </Stack>
          <CatalogSyncBanner />
        </View>
      )}
    </AppErrorBoundary>
  );
}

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
        <ThemeProvider>
          <RootContent ready={ready} bootError={bootError} />
        </ThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
