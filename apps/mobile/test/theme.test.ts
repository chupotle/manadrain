import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initializeAppContext, resetAppContext } from '../src/store/appContext';
import { THEME_MODE_KEY, useSettingsStore } from '../src/store/settingsStore';
import {
  applyMaterialYouOverrides,
  darkScheme,
  lightScheme,
  resolveThemeScheme,
  type MaterialYouPaletteResult,
} from '../src/theme/schemes';
import { corner, space, tabularNums, tokens, typeScale } from '../src/theme/tokens';
import { BetterSqliteTestDriver } from './betterSqliteTestDriver';

describe('Material Design 3 theme tokens & schemes', () => {
  it('defines complete 4dp/8dp spacing, shape corners, and M3 typography scale', () => {
    expect(space).toEqual({
      xs: 4,
      sm: 8,
      md: 12,
      lg: 16,
      xl: 24,
      xxl: 32,
    });
    expect(corner).toEqual({
      xs: 4,
      sm: 8,
      md: 12,
      lg: 16,
      xl: 28,
      full: 999,
    });
    expect(tabularNums).toEqual({ fontVariant: ['tabular-nums'] });
    expect(tokens.typeScale).toBe(typeScale);

    const expectedRoles = [
      'headlineSmall',
      'titleLarge',
      'titleMedium',
      'titleSmall',
      'bodyLarge',
      'bodyMedium',
      'bodySmall',
      'labelLarge',
      'labelMedium',
      'labelSmall',
    ] as const;

    for (const role of expectedRoles) {
      const entry = typeScale[role];
      expect(entry.fontSize).toBeGreaterThan(0);
      expect(entry.lineHeight).toBeGreaterThanOrEqual(entry.fontSize);
      expect(['400', '500', '600']).toContain(entry.fontWeight);
    }
  });

  it('provides distinct neutral Material Dark and crisp Material Light schemes with borderless tonal MTG signals', () => {
    expect(darkScheme.surface).toBe('#121316');
    expect(darkScheme.primary).toBe('#8AB4F8');
    expect(darkScheme.signals.gold).toEqual({ fg: '#F2B84B', bg: '#332712' });
    expect(darkScheme.signals.green).toEqual({ fg: '#6DD58C', bg: '#142E1E' });
    expect(darkScheme.signals.staple).toEqual({ fg: '#C5B4F8', bg: '#26213B' });
    expect(darkScheme.signals.commander).toEqual({ fg: '#78D9EC', bg: '#122D35' });
    expect(darkScheme.badgeTones.gold.border).toBe('transparent');

    for (const provider of ['tcgplayer', 'cardkingdom', 'cardmarket', 'manapool'] as const) {
      expect(darkScheme.marketplaces[provider].fg).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(darkScheme.marketplaces[provider].bg).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(lightScheme.marketplaces[provider].fg).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(lightScheme.marketplaces[provider].bg).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }

    expect(lightScheme.surface).toBe('#F8F9FB');
    expect(lightScheme.primary).toBe('#1A73E8');
    expect(lightScheme.signals.gold).toEqual({ fg: '#8A5A00', bg: '#FEF0D1' });
    expect(lightScheme.signals.green).toEqual({ fg: '#137333', bg: '#E6F4EA' });
    expect(lightScheme.signals.staple).toEqual({ fg: '#5B3FD1', bg: '#EDE7FE' });
    expect(lightScheme.signals.commander).toEqual({ fg: '#00687A', bg: '#D8F3F8' });
    expect(lightScheme.badgeTones.cyan.border).toBe('transparent');

    // Scanner frosted scrim stays dark over live camera in both schemes
    expect(darkScheme.scrimSurface).toBe('rgba(18, 19, 22, 0.86)');
    expect(lightScheme.scrimSurface).toBe('rgba(18, 19, 22, 0.86)');
  });

  it('resolves dark, light, and system modes accurately', () => {
    const fixedDark = resolveThemeScheme('dark', 'light');
    expect(fixedDark.resolvedMode).toBe('dark');
    expect(fixedDark.isDark).toBe(true);
    expect(fixedDark.isDynamic).toBe(false);
    expect(fixedDark.scheme).toBe(darkScheme);

    const fixedLight = resolveThemeScheme('light', 'dark');
    expect(fixedLight.resolvedMode).toBe('light');
    expect(fixedLight.isDark).toBe(false);
    expect(fixedLight.isDynamic).toBe(false);
    expect(fixedLight.scheme).toBe(lightScheme);

    const sysLight = resolveThemeScheme('system', 'light');
    expect(sysLight.resolvedMode).toBe('light');
    expect(sysLight.scheme).toBe(lightScheme);

    const sysDark = resolveThemeScheme('system', 'dark');
    expect(sysDark.resolvedMode).toBe('dark');
    expect(sysDark.scheme).toBe(darkScheme);

    const sysUnknown = resolveThemeScheme('system', null);
    expect(sysUnknown.resolvedMode).toBe('dark');
    expect(sysUnknown.scheme).toBe(darkScheme);
  });

  it('resolves material_you with Android 12+ dynamic wallpaper tokens and preserves MTG signals', () => {
    const dynamicPalette: MaterialYouPaletteResult = {
      supported: true,
      dark: {
        surface: '#141218',
        surfaceContainerLow: '#1D1B20',
        primary: '#D0BCFF',
        onPrimary: '#381E72',
        primaryContainer: '#4F378B',
        onPrimaryContainer: '#EADDFF',
      },
      light: {
        surface: '#FEF7FF',
        surfaceContainerLow: '#F7F2FA',
        primary: '#6750A4',
        onPrimary: '#FFFFFF',
        primaryContainer: '#EADDFF',
        onPrimaryContainer: '#21005D',
      },
    };

    const dynDark = resolveThemeScheme('material_you', 'dark', dynamicPalette);
    expect(dynDark.resolvedMode).toBe('dark');
    expect(dynDark.isDark).toBe(true);
    expect(dynDark.isDynamic).toBe(true);
    expect(dynDark.scheme.surface).toBe('#141218');
    expect(dynDark.scheme.primary).toBe('#D0BCFF');
    expect(dynDark.scheme.primaryContainer).toBe('#4F378B');
    // MTG signal colors, marketplace tokens, and frosted dark camera scrim remain intact
    expect(dynDark.scheme.signals.gold).toEqual(darkScheme.signals.gold);
    expect(dynDark.scheme.marketplaces).toEqual(darkScheme.marketplaces);
    expect(dynDark.scheme.scrimSurface).toBe(darkScheme.scrimSurface);

    const dynLight = resolveThemeScheme('material_you', 'light', dynamicPalette);
    expect(dynLight.resolvedMode).toBe('light');
    expect(dynLight.isDark).toBe(false);
    expect(dynLight.isDynamic).toBe(true);
    expect(dynLight.scheme.surface).toBe('#FEF7FF');
    expect(dynLight.scheme.primary).toBe('#6750A4');
    expect(dynLight.scheme.signals.green).toEqual(lightScheme.signals.green);
    expect(dynLight.scheme.marketplaces).toEqual(lightScheme.marketplaces);
  });

  it('gracefully falls back to System Material Dark/Light when material_you is unsupported', () => {
    const unsupported: MaterialYouPaletteResult = { supported: false };

    const fallbackDark = resolveThemeScheme('material_you', 'dark', unsupported);
    expect(fallbackDark.resolvedMode).toBe('dark');
    expect(fallbackDark.isDynamic).toBe(false);
    expect(fallbackDark.scheme).toBe(darkScheme);

    const fallbackLight = resolveThemeScheme('material_you', 'light', unsupported);
    expect(fallbackLight.resolvedMode).toBe('light');
    expect(fallbackLight.isDynamic).toBe(false);
    expect(fallbackLight.scheme).toBe(lightScheme);
  });

  it('ignores malformed hex values in applyMaterialYouOverrides', () => {
    const merged = applyMaterialYouOverrides(darkScheme, {
      primary: 'not-a-hex',
      surface: '#1A1C1E',
    });
    expect(merged.primary).toBe(darkScheme.primary);
    expect(merged.surface).toBe('#1A1C1E');
  });
});

describe('settingsStore.setThemeMode persistence', () => {
  let tmpDir: string | null = null;

  afterEach(() => {
    resetAppContext();
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it('defaults to dark and persists light / system / material_you across restarts', () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'manadrain-theme-test-'));
    const userDbPath = path.join(tmpDir, 'user.db');

    const driver1 = new BetterSqliteTestDriver(userDbPath);
    const services1 = initializeAppContext({ driver: driver1 });
    expect(useSettingsStore.getState().themeMode).toBe('dark');
    expect(services1.userRepo.getSetting(THEME_MODE_KEY)).toBe('dark');

    useSettingsStore.getState().setThemeMode('light');
    expect(useSettingsStore.getState().themeMode).toBe('light');
    expect(services1.userRepo.getSetting(THEME_MODE_KEY)).toBe('light');

    useSettingsStore.getState().setThemeMode('material_you');
    expect(useSettingsStore.getState().themeMode).toBe('material_you');
    expect(services1.userRepo.getSetting(THEME_MODE_KEY)).toBe('material_you');

    // Simulate cold app restart against the same persisted user.db
    resetAppContext();
    const driver2 = new BetterSqliteTestDriver(userDbPath);
    initializeAppContext({ driver: driver2 });
    expect(useSettingsStore.getState().themeMode).toBe('material_you');

    useSettingsStore.getState().setThemeMode('system');
    resetAppContext();
    const driver3 = new BetterSqliteTestDriver(userDbPath);
    initializeAppContext({ driver: driver3 });
    expect(useSettingsStore.getState().themeMode).toBe('system');
  });
});
