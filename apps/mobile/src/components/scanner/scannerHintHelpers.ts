/**
 * Pure RN-free helper for resolving the scanner status/latch micro-pill label
 * so `ScannerHUD` never displays "SCANNED · SWAP OR TAP" next to an unrelated
 * earlier card after the user removes the latched card with `-` or views another
 * item in the triage drawer.
 */

export interface ResolveScannerHintInput {
  statusHint?: string | null;
  focusLocked?: boolean;
  isLatched?: boolean;
  latchedOracleId?: string | null;
  focusedOracleId?: string | null;
  latchedItemExists?: boolean;
}

export function resolveScannerHintLabel({
  statusHint = null,
  focusLocked = false,
  isLatched = false,
  latchedOracleId = null,
  focusedOracleId = null,
  latchedItemExists = false,
}: ResolveScannerHintInput): string | null {
  if (statusHint) {
    return statusHint;
  }
  if (focusLocked) {
    return 'FOCUS LOCKED · DOUBLE-TAP TO UNLOCK';
  }
  if (!isLatched) {
    return null;
  }
  if (!latchedOracleId || focusedOracleId === latchedOracleId) {
    return 'SCANNED · SWAP OR TAP';
  }
  if (latchedItemExists) {
    return 'VIEWING EARLIER CARD · TAP TO SCAN';
  }
  return 'REMOVED · SWAP CARD OR TAP TO RESCAN';
}
