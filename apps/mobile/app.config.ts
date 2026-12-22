import type { ConfigContext, ExpoConfig } from 'expo/config';
import mobilePkg from './package.json';

const DEFAULT_CATALOG_MANIFEST_URL =
  'https://github.com/chupotle/manadrain/releases/download/catalog-latest/manifest.json';

const ANDROID_VERSION_CODE = Math.max(
  1,
  Number.parseInt(process.env.ANDROID_VERSION_CODE ?? process.env.GITHUB_RUN_NUMBER ?? '1', 10) ||
    1,
);

const IOS_BUILD_NUMBER = String(
  Math.max(
    1,
    Number.parseInt(process.env.IOS_BUILD_NUMBER ?? process.env.GITHUB_RUN_NUMBER ?? '1', 10) || 1,
  ),
);

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: 'ManaDrain',
  slug: 'manadrain',
  version: process.env.MANADRAIN_APP_VERSION ?? mobilePkg.version,
  scheme: 'manadrain',
  orientation: 'portrait',
  userInterfaceStyle: 'dark',
  newArchEnabled: true,
  ios: {
    bundleIdentifier: 'com.manadrain.app',
    buildNumber: IOS_BUILD_NUMBER,
    supportsTablet: false,
    infoPlist: {
      NSCameraUsageDescription:
        'ManaDrain uses the camera to scan Magic: The Gathering cards completely offline.',
    },
  },
  android: {
    package: 'com.manadrain.app',
    versionCode: ANDROID_VERSION_CODE,
    edgeToEdgeEnabled: true,
    permissions: ['android.permission.CAMERA'],
    adaptiveIcon: {
      backgroundColor: '#0B0E14',
    },
  },
  plugins: [
    'expo-router',
    [
      'expo-sqlite',
      {
        enableFTS: true,
      },
    ],
    [
      'react-native-vision-camera',
      {
        cameraPermissionText:
          'ManaDrain uses your camera to scan Magic: The Gathering cards offline.',
        enableMicrophonePermission: false,
      },
    ],
    [
      'expo-audio',
      {
        microphonePermission: false,
      },
    ],
    // Local dual-crop OCR Frame Processor config plugin (M2):
    './plugins/withManadrainOcr',
  ],
  experiments: {
    typedRoutes: true,
  },
  extra: {
    catalogManifestUrl:
      process.env.MANADRAIN_CATALOG_MANIFEST_URL ??
      process.env.EXPO_PUBLIC_CATALOG_MANIFEST_URL ??
      DEFAULT_CATALOG_MANIFEST_URL,
  },
});
