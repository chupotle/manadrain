/**
 * Shared CSV export/share helper for ManaDrain mobile screens and modals.
 *
 * Intentionally NOT re-exported from `src/utils/index.ts` so pure-TS Node
 * Vitest tests importing `src/utils` never pull in Expo or React Native modules.
 */

import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { Alert, Share } from 'react-native';

export interface ShareCsvFileOptions {
  filename: string;
  csvContent: string;
  dialogTitle: string;
  /** Optional title enabling plain-text `Share.share` fallback when file sharing is unavailable or fails. */
  plainShareTitle?: string;
}

export type ShareCsvResult = 'shared_file' | 'shared_text' | 'saved_only';

/**
 * Writes UTF-8 CSV content into the app cache/document directory and opens the
 * native file share sheet, optionally falling back to plain-text `Share.share`.
 */
export async function shareCsvFile({
  filename,
  csvContent,
  dialogTitle,
  plainShareTitle,
}: ShareCsvFileOptions): Promise<ShareCsvResult> {
  const baseDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
  let fileUri: string | null = null;

  if (baseDir) {
    try {
      const targetUri = `${baseDir}${filename}`;
      await FileSystem.writeAsStringAsync(targetUri, csvContent, {
        encoding: FileSystem.EncodingType.UTF8,
      });
      fileUri = targetUri;

      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(targetUri, {
          mimeType: 'text/csv',
          UTI: 'public.comma-separated-values-text',
          dialogTitle,
        });
        return 'shared_file';
      }
    } catch (err) {
      if (!plainShareTitle) {
        throw err;
      }
    }
  }

  if (plainShareTitle) {
    await Share.share({
      title: plainShareTitle,
      message: csvContent,
    });
    return 'shared_text';
  }

  if (fileUri) {
    Alert.alert('CSV Exported', `Saved ${filename} to:\n${fileUri}`);
  } else {
    Alert.alert('Export Ready', `Generated ${filename} (${csvContent.length} bytes).`);
  }
  return 'saved_only';
}
