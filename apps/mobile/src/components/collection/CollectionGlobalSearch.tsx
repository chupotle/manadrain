/**
 * CollectionGlobalSearch — Full-screen modal for searching cards across all
 * Binders, Wishlists, and Decks simultaneously from the Collection Hub.
 */

import { Ionicons } from '@expo/vector-icons';
import { useEffect, useMemo, useState } from 'react';
import { FlatList, Modal, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { type ColorScheme, type ThemeTokens, useTheme } from '../../theme';
import {
  filterAndSortCollectionEntries,
  formatCardCount,
  type EnrichedCollectionEntry,
} from './collectionHelpers';
import { CollectionEntryRow } from './CollectionEntryViews';

export interface CollectionGlobalSearchProps {
  visible: boolean;
  allEntries: readonly EnrichedCollectionEntry[];
  onSelectEntry: (item: EnrichedCollectionEntry) => void;
  onClose: () => void;
}

export function CollectionGlobalSearch({
  visible,
  allEntries,
  onSelectEntry,
  onClose,
}: CollectionGlobalSearchProps) {
  const { scheme, tokens } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = useMemo(() => createStyles(scheme, tokens), [scheme, tokens]);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (!visible) {
      setQuery('');
    }
  }, [visible]);

  const matches = useMemo(
    () =>
      filterAndSortCollectionEntries(
        allEntries,
        {
          searchQuery: query,
          finishFilter: 'all',
          bucketFilter: 'all',
          priceFloorCents: 0,
          missingOnly: false,
          sortKey: 'value_desc',
        },
        false,
      ),
    [allEntries, query],
  );

  const totalCards = useMemo(
    () => matches.reduce((sum, item) => sum + item.entry.quantity, 0),
    [matches],
  );

  return (
    <Modal visible={visible} animationType="fade" onRequestClose={onClose}>
      <View
        style={[
          styles.screen,
          { paddingTop: Math.max(insets.top, tokens.space.sm) },
        ]}
      >
        <View style={styles.searchBarRow}>
          <Pressable
            onPress={onClose}
            hitSlop={8}
            style={styles.backBtn}
            accessibilityRole="button"
            accessibilityLabel="Close global search"
          >
            <Ionicons name="arrow-back" size={22} color={scheme.onSurface} />
          </Pressable>

          <View style={styles.searchBox}>
            <Ionicons name="search-outline" size={18} color={scheme.onSurfaceVariant} />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="Search all binders, lists, decks..."
              placeholderTextColor={scheme.onSurfaceVariant}
              style={styles.searchInput}
              autoFocus
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
            />
            {query.length > 0 ? (
              <Pressable onPress={() => setQuery('')} hitSlop={8}>
                <Ionicons name="close-circle" size={18} color={scheme.onSurfaceVariant} />
              </Pressable>
            ) : null}
          </View>
        </View>

        <View style={styles.countRow}>
          <Text style={styles.countText}>
            {formatCardCount(totalCards)} across all spaces
          </Text>
        </View>

        <FlatList
          data={matches}
          keyExtractor={(item) => String(item.entry.id)}
          renderItem={({ item }) => (
            <CollectionEntryRow
              item={item}
              showSourceContainer
              onPress={(selected) => {
                onClose();
                onSelectEntry(selected);
              }}
            />
          )}
          contentContainerStyle={{
            paddingBottom: Math.max(insets.bottom, tokens.space.xl),
          }}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          ListEmptyComponent={
            <View style={styles.empty}>
              <Ionicons name="search-outline" size={32} color={scheme.onSurfaceVariant} />
              <Text style={styles.emptyTitle}>No matching cards</Text>
              <Text style={styles.emptySub}>
                Try searching by card name, set code, notes, or container name.
              </Text>
            </View>
          }
        />
      </View>
    </Modal>
  );
}

function createStyles(scheme: ColorScheme, tokens: ThemeTokens) {
  return StyleSheet.create({
    screen: {
      flex: 1,
      backgroundColor: scheme.surface,
    },
    searchBarRow: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: tokens.space.sm,
      paddingVertical: tokens.space.sm,
      gap: tokens.space.xs,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: scheme.outlineVariant,
    },
    backBtn: {
      width: 40,
      height: 40,
      borderRadius: tokens.corner.full,
      alignItems: 'center',
      justifyContent: 'center',
    },
    searchBox: {
      flex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: scheme.surfaceContainerHigh,
      borderRadius: tokens.corner.full,
      paddingHorizontal: 14,
      height: 44,
      gap: tokens.space.sm,
      marginRight: tokens.space.xs,
    },
    searchInput: {
      flex: 1,
      ...tokens.typeScale.bodyMedium,
      color: scheme.onSurface,
      padding: 0,
    },
    countRow: {
      paddingHorizontal: tokens.space.lg,
      paddingVertical: tokens.space.sm,
    },
    countText: {
      ...tokens.typeScale.labelSmall,
      ...tokens.tabularNums,
      color: scheme.onSurfaceVariant,
    },
    empty: {
      alignItems: 'center',
      justifyContent: 'center',
      paddingVertical: tokens.space.xxl,
      paddingHorizontal: tokens.space.xl,
      gap: 6,
    },
    emptyTitle: {
      ...tokens.typeScale.titleMedium,
      color: scheme.onSurface,
    },
    emptySub: {
      ...tokens.typeScale.bodySmall,
      color: scheme.onSurfaceVariant,
      textAlign: 'center',
    },
  });
}
