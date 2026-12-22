import type { ConfigContext, ExpoConfig } from 'expo/config';

const DEFAULT_CATALOG_MANIFEST_URL =
  'https://chupotle.github.io/manadrain/catalog/manifest.json';

export default ({ config }: ConfigContext): ExpoConfig => ({
  ...config,
  name: 'ManaDrain',
  slug: 'manadrain',
  version: '0.1.0',
  scheme: 'manadrain',
  orientation: 'portrait',
  userInterfaceStyle: 'dark',
  newArchEnabled: true,
  ios: {
    bundleIdentifier: 'com.manadrain.app',
    supportsTablet: false,
    infoPlist: {
      NSCameraUsageDescription:
        'ManaDrain uses the camera to scan Magic: The Gathering cards completely offline.',
    },
  },
  android: {
    package: 'com.manadrain.app',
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
      process.env.EXPO_PUBLIC_CATALOG_MANIFEST_URL ?? DEFAULT_CATALOG_MANIFEST_URL,
  },
});
