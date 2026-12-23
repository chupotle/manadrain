/**
 * Shared CSV/text export, share, and clipboard helpers for ManaDrain mobile screens and modals.
 *
 * Intentionally NOT re-exported from `src/utils/index.ts` so pure-TS Node
 * Vitest tests importing `src/utils` never pull in Expo or React Native modules.
 */

import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { Alert, Share } from 'react-native';
import { copyReportToClipboard } from '../diagnostics';

export interface ShareExportFileOptions {
  filename: string;
  content: string;
  mimeType: 'text/csv' | 'text/plain';
  uti: 'public.comma-separated-values-text' | 'public.plain-text';
  dialogTitle: string;
  /** Optional title enabling plain-text `Share.share` fallback when file sharing is unavailable or fails. */
  plainShareTitle?: string;
}

export interface ShareCsvFileOptions {
  filename: string;
  csvContent: string;
  dialogTitle: string;
  /** Optional title enabling plain-text `Share.share` fallback when file sharing is unavailable or fails. */
  plainShareTitle?: string;
}

export type ShareCsvResult = 'shared_file' | 'shared_text' | 'saved_only';

/**
 * Copies exported list text to the system clipboard via the native diagnostics bridge
 * (or Web clipboard fallback where available).
 */
export function copyExportText(text: string): Promise<boolean> {
  return copyReportToClipboard(text);
}

/**
 * Writes UTF-8 export content (`.csv` or `.txt`) into the app cache/document directory
 * and opens the native file share sheet, optionally falling back to plain-text `Share.share`.
 */
export async function shareExportFile({
  filename,
  content,
  mimeType,
  uti,
  dialogTitle,
  plainShareTitle,
}: ShareExportFileOptions): Promise<ShareCsvResult> {
  const baseDir = FileSystem.cacheDirectory ?? FileSystem.documentDirectory;
  let fileUri: string | null = null;

  if (baseDir) {
    try {
      const targetUri = `${baseDir}${filename}`;
      await FileSystem.writeAsStringAsync(targetUri, content, {
        encoding: FileSystem.EncodingType.UTF8,
      });
      fileUri = targetUri;

      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(targetUri, {
          mimeType,
          UTI: uti,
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
      message: content,
    });
    return 'shared_text';
  }

  if (fileUri) {
    Alert.alert('Export Saved', `Saved ${filename} to:\n${fileUri}`);
  } else {
    Alert.alert('Export Ready', `Generated ${filename} (${content.length} bytes).`);
  }
  return 'saved_only';
}

/**
 * Writes UTF-8 CSV content into the app cache/document directory and opens the
 * native file share sheet, optionally falling back to plain-text `Share.share`.
 */
export function shareCsvFile({
  filename,
  csvContent,
  dialogTitle,
  plainShareTitle,
}: ShareCsvFileOptions): Promise<ShareCsvResult> {
  return shareExportFile({
    filename,
    content: csvContent,
    mimeType: 'text/csv',
    uti: 'public.comma-separated-values-text',
    dialogTitle,
    plainShareTitle,
  });
}
