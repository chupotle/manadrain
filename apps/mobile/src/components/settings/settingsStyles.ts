import { StyleSheet } from 'react-native';

/**
 * Shared Material Design 3 grouped-list styles for the Settings screen
 * and its extracted section components.
 */
export const settingsStyles = StyleSheet.create({
  sectionBlock: {
    gap: 8,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingRight: 4,
  },
  sectionHeaderLabel: {
    paddingHorizontal: 4,
  },
  headerTextBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  groupCard: {
    borderRadius: 16,
    overflow: 'hidden',
  },
  groupPadding: {
    padding: 14,
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    minHeight: 56,
  },
  listRowText: {
    flex: 1,
    gap: 2,
  },
  insetDivider: {
    height: StyleSheet.hairlineWidth,
    marginLeft: 46,
  },
  fullDivider: {
    height: StyleSheet.hairlineWidth,
  },
  segmentedTrack: {
    flexDirection: 'row',
    borderRadius: 999,
    padding: 3,
    gap: 3,
  },
  segmentItem: {
    flex: 1,
    minHeight: 36,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  tonalChip: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
  },
  feedbackBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: 12,
  },
});
