/**
 * CameraErrorBoundary — Dedicated React ErrorBoundary around VisionCamera's `<Camera>`.
 *
 * Guarantees that any synchronous render error (e.g. an unexpected device/format
 * mismatch on a secondary rear sensor) never crashes the entire app: it notifies
 * `ScanScreen` so the failing lens can be excluded and automatically recovers once
 * `deviceId` switches to a working fallback lens.
 */

import React from 'react';
import { logError } from '../../diagnostics';

export interface CameraErrorBoundaryProps {
  /** Currently bound camera device ID; changing this prop resets error state automatically. */
  deviceId: string;
  /** Invoked when `<Camera>` throws during render so `ScanScreen` can exclude the lens and fall back. */
  onCameraError: (deviceId: string, error: Error) => void;
  /** Fallback UI rendered while recovering or if no working camera remains. */
  fallback: React.ReactNode;
  children: React.ReactNode;
}

interface CameraErrorBoundaryState {
  hasError: boolean;
}

export class CameraErrorBoundary extends React.Component<
  CameraErrorBoundaryProps,
  CameraErrorBoundaryState
> {
  constructor(props: CameraErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): CameraErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    logError('CameraErrorBoundary', error, {
      deviceId: this.props.deviceId,
      ...(info.componentStack
        ? { componentStack: info.componentStack.trim().slice(0, 1200) }
        : {}),
    });
    this.props.onCameraError(this.props.deviceId, error);
  }

  override componentDidUpdate(prevProps: CameraErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.deviceId !== this.props.deviceId) {
      this.setState({ hasError: false });
    }
  }

  override render(): React.ReactNode {
    if (this.state.hasError) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}
