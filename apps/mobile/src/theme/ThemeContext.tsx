/**
 * ThemeProvider & useTheme — Provides Material Design 3 color schemes, spacing,
 * corner, and typography tokens across ManaDrain, synced with `settingsStore.themeMode`,
 * OS color scheme, and Android 12+ Material You dynamic wallpaper colors.
 */

import { StatusBar } from 'expo-status-bar';
import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus, useColorScheme } from 'react-native';
import { useSettingsStore } from '../store/settingsStore';
import { fetchMaterialYouPalette } from './materialYou';
import {
  type ColorScheme,
  darkScheme,
  type MaterialYouPaletteResult,
  type ResolvedThemeMode,
  resolveThemeScheme,
  type ThemeMode,
} from './schemes';
import { type ThemeTokens, tokens } from './tokens';

export interface ThemeContextValue {
  mode: ThemeMode;
  resolvedMode: ResolvedThemeMode;
  isDark: boolean;
  isDynamic: boolean;
  materialYouSupported: boolean;
  scheme: ColorScheme;
  tokens: ThemeTokens;
}

const DEFAULT_THEME_CONTEXT: ThemeContextValue = {
  mode: 'dark',
  resolvedMode: 'dark',
  isDark: true,
  isDynamic: false,
  materialYouSupported: false,
  scheme: darkScheme,
  tokens,
};

const ThemeContext = createContext<ThemeContextValue>(DEFAULT_THEME_CONTEXT);

export interface ThemeProviderProps {
  children: React.ReactNode;
}

export function ThemeProvider({ children }: ThemeProviderProps) {
  const mode = useSettingsStore((s) => s.themeMode);
  const systemColorScheme = useColorScheme();
  const [materialYouPalette, setMaterialYouPalette] =
    useState<MaterialYouPaletteResult | null>(null);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);

  useEffect(() => {
    let active = true;

    const refreshPalette = () => {
      void fetchMaterialYouPalette().then((res) => {
        if (active) {
          setMaterialYouPalette(res);
        }
      });
    };

    refreshPalette();

    const sub = AppState.addEventListener('change', (nextState) => {
      const prev = appStateRef.current;
      appStateRef.current = nextState;
      if (prev !== 'active' && nextState === 'active') {
        refreshPalette();
      }
    });

    return () => {
      active = false;
      sub.remove();
    };
  }, []);

  const value = useMemo<ThemeContextValue>(() => {
    const resolved = resolveThemeScheme(
      mode,
      systemColorScheme,
      materialYouPalette,
    );
    return {
      mode,
      resolvedMode: resolved.resolvedMode,
      isDark: resolved.isDark,
      isDynamic: resolved.isDynamic,
      materialYouSupported: Boolean(materialYouPalette?.supported),
      scheme: resolved.scheme,
      tokens,
    };
  }, [mode, systemColorScheme, materialYouPalette]);

  return (
    <ThemeContext.Provider value={value}>
      <StatusBar
        style={value.isDark ? 'light' : 'dark'}
        backgroundColor={value.scheme.surface}
      />
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}
