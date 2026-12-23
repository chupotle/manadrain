import { Ionicons } from '@expo/vector-icons';
import type { BottomTabBarProps } from '@react-navigation/bottom-tabs';
import { Tabs } from 'expo-router';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../src/theme';

type TabRouteName = 'search' | 'watchlist' | 'scan' | 'collection' | 'settings';

const TAB_ICONS: Record<
  TabRouteName,
  {
    active: keyof typeof Ionicons.glyphMap;
    inactive: keyof typeof Ionicons.glyphMap;
    label: string;
  }
> = {
  search: { active: 'search', inactive: 'search-outline', label: 'Search' },
  watchlist: { active: 'star', inactive: 'star-outline', label: 'Watchlist' },
  scan: { active: 'scan', inactive: 'scan-outline', label: 'Scan' },
  collection: { active: 'albums', inactive: 'albums-outline', label: 'Collection' },
  settings: { active: 'settings', inactive: 'settings-outline', label: 'Settings' },
};

function MaterialNavigationBar({
  state,
  descriptors,
  navigation,
}: BottomTabBarProps) {
  const { scheme, tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const bottomPad = Math.max(insets.bottom, tokens.space.sm);

  return (
    <View
      style={[
        styles.navBar,
        {
          backgroundColor: scheme.surfaceContainer,
          borderTopColor: scheme.outlineVariant,
          paddingBottom: bottomPad,
        },
      ]}
    >
      {state.routes.map((route, index) => {
        const isFocused = state.index === index;
        const descriptor = descriptors[route.key];
        const options = descriptor?.options;
        const routeKey = route.name as TabRouteName;
        const meta = TAB_ICONS[routeKey] ?? {
          active: 'ellipse',
          inactive: 'ellipse-outline',
          label: typeof options?.title === 'string' ? options.title : route.name,
        };
        const label =
          typeof options?.tabBarLabel === 'string'
            ? options.tabBarLabel
            : typeof options?.title === 'string'
              ? options.title
              : meta.label;
        const isScan = routeKey === 'scan';

        const onPress = () => {
          const event = navigation.emit({
            type: 'tabPress',
            target: route.key,
            canPreventDefault: true,
          });
          if (!isFocused && !event.defaultPrevented) {
            navigation.navigate(route.name, route.params);
          }
        };

        const onLongPress = () => {
          navigation.emit({
            type: 'tabLongPress',
            target: route.key,
          });
        };

        const iconColor = isScan
          ? isFocused
            ? scheme.onPrimary
            : scheme.onPrimaryContainer
          : isFocused
            ? scheme.onPrimaryContainer
            : scheme.onSurfaceVariant;

        const labelColor = isFocused
          ? scheme.onSurface
          : scheme.onSurfaceVariant;

        return (
          <Pressable
            key={route.key}
            accessibilityRole="button"
            accessibilityState={isFocused ? { selected: true } : {}}
            accessibilityLabel={options?.tabBarAccessibilityLabel ?? label}
            onPress={onPress}
            onLongPress={onLongPress}
            android_ripple={{ color: scheme.ripple, borderless: true }}
            style={styles.tabItem}
          >
            <View
              style={[
                styles.indicatorPill,
                isScan && {
                  backgroundColor: isFocused
                    ? scheme.primary
                    : scheme.primaryContainer,
                },
                !isScan &&
                  isFocused && {
                    backgroundColor: scheme.primaryContainer,
                  },
              ]}
            >
              <Ionicons
                name={isFocused ? meta.active : meta.inactive}
                size={22}
                color={iconColor}
              />
            </View>
            <Text
              numberOfLines={1}
              style={[
                tokens.typeScale.labelMedium,
                {
                  color: labelColor,
                  fontWeight: isFocused ? '600' : '500',
                },
              ]}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export default function TabsLayout() {
  const { scheme, tokens } = useTheme();

  return (
    <Tabs
      initialRouteName="search"
      tabBar={(props) => <MaterialNavigationBar {...props} />}
      screenOptions={{
        headerStyle: {
          backgroundColor: scheme.surface,
        },
        headerTitleStyle: {
          ...tokens.typeScale.titleLarge,
          color: scheme.onSurface,
        },
        headerTintColor: scheme.onSurface,
        headerShadowVisible: false,
      }}
    >
      <Tabs.Screen name="search" options={{ title: 'Search' }} />
      <Tabs.Screen name="watchlist" options={{ title: 'Watchlist' }} />
      <Tabs.Screen
        name="scan"
        options={{
          title: 'Scan',
          headerShown: false,
        }}
      />
      <Tabs.Screen name="collection" options={{ title: 'Collection' }} />
      <Tabs.Screen name="settings" options={{ title: 'Settings' }} />
    </Tabs>
  );
}

const styles = StyleSheet.create({
  navBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 10,
    paddingHorizontal: 4,
    minHeight: 72,
  },
  tabItem: {
    flex: 1,
    minHeight: 48,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  indicatorPill: {
    width: 64,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
