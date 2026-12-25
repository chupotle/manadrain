/**
 * Expo Config Plugin for ManaDrain's thin native dual-ROI OCR VisionCamera v4
 * Frame Processor Plugin (`"scanCardRois"`), streaming catalog I/O, and
 * native crash & diagnostics capture + isolated `:crash` recovery viewer.
 *
 * Android:
 * - Adds `com.google.mlkit:text-recognition:16.0.1` to `android/app/build.gradle`
 * - Copies Kotlin plugin + diagnostics + CrashReportActivity files into
 *   `android/app/src/main/java/com/manadrain/ocr/`
 * - Registers `ManadrainOcrFrameProcessorPluginPackage()` + early crash handler
 *   and `:crash` process guard in `MainApplication.kt` (or `.java`)
 * - Registers `ManadrainCrashReportActivity` (`android:process=":crash"`) and
 *   static home-screen long-press `"Crash Logs"` launcher shortcut (`res/xml/shortcuts.xml`)
 *
 * iOS:
 * - Copies Swift + Objective-C plugin & diagnostics files into `ios/<projectName>/ManadrainOcr/`
 * - Adds them idempotently to the main Xcode target's Sources build phase
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withMainApplication,
  withStringsXml,
  withXcodeProject,
} = require('expo/config-plugins');

const MLKIT_DEPENDENCY = 'com.google.mlkit:text-recognition:16.0.1';
const KOTLIN_PACKAGE_IMPORT = 'com.manadrain.ocr.ManadrainOcrFrameProcessorPluginPackage';
const KOTLIN_DIAGNOSTICS_IMPORT = 'com.manadrain.ocr.ManadrainDiagnosticsModule';
const KOTLIN_HTTP_CLIENT_SETUP_IMPORT = 'com.manadrain.ocr.ManadrainHttpClientSetup';
const KOTLIN_CRASH_ACTIVITY_IMPORT = 'com.manadrain.ocr.ManadrainCrashReportActivity';
const CRASH_ACTIVITY_CLASS = 'com.manadrain.ocr.ManadrainCrashReportActivity';

const ANDROID_FILES = [
  'ArtHashIndex.kt',
  'CardBoundsDetector.kt',
  'OcrLineFilter.kt',
  'YuvFrameImageOps.kt',
  'ManadrainOcrFrameProcessorPlugin.kt',
  'ManadrainOcrFrameProcessorPluginPackage.kt',
  'ManadrainCatalogIoModule.kt',
  'ManadrainHttpClientSetup.kt',
  'TombstoneProtoDecoder.kt',
  'ManadrainDiagnosticsModule.kt',
  'ManadrainCrashReportActivity.kt',
  'ManadrainSoundPoolModule.kt',
];
const IOS_FILES = [
  'ArtHashIndex.swift',
  'CardBoundsDetector.swift',
  'OcrLineFilter.swift',
  'YuvFrameImageOps.swift',
  'ManadrainOcrFrameProcessorPlugin.swift',
  'ManadrainOcrFrameProcessorPlugin.m',
  'ManadrainCatalogIoModule.swift',
  'ManadrainCatalogIoModule.m',
  'ManadrainDiagnosticsModule.swift',
  'ManadrainDiagnosticsModule.m',
  'ManadrainSoundPoolModule.swift',
  'ManadrainSoundPoolModule.m',
];

function addMlKitDependency(buildGradleContents) {
  if (buildGradleContents.includes(MLKIT_DEPENDENCY)) {
    return buildGradleContents;
  }

  const depLine = `    implementation("${MLKIT_DEPENDENCY}")`;
  const dependenciesBlockRe = /dependencies\s*\{/;
  if (!dependenciesBlockRe.test(buildGradleContents)) {
    return `${buildGradleContents}\ndependencies {\n${depLine}\n}\n`;
  }

  return buildGradleContents.replace(
    dependenciesBlockRe,
    (match) => `${match}\n${depLine}`,
  );
}

function ensureImport(contents, fqn, language) {
  if (contents.includes(fqn)) {
    return contents;
  }
  const importStatement =
    language === 'java' ? `import ${fqn};` : `import ${fqn}`;
  return contents.replace(
    /^(package\s+[^\n]+\n)/m,
    `$1\n${importStatement}\n`,
  );
}

function registerPackageInMainApplication(contents, language) {
  let updated = contents;

  updated = ensureImport(updated, KOTLIN_PACKAGE_IMPORT, language);
  updated = ensureImport(updated, KOTLIN_DIAGNOSTICS_IMPORT, language);
  updated = ensureImport(updated, KOTLIN_HTTP_CLIENT_SETUP_IMPORT, language);
  updated = ensureImport(updated, KOTLIN_CRASH_ACTIVITY_IMPORT, language);

  if (
    !updated.includes('ManadrainOcrFrameProcessorPluginPackage()') &&
    !updated.includes('new ManadrainOcrFrameProcessorPluginPackage()')
  ) {
    if (language === 'java') {
      const javaReturnRe =
        /(List<ReactPackage>\s+packages\s*=\s*new\s+PackageList\(this\)\.getPackages\(\);)/;
      if (javaReturnRe.test(updated)) {
        updated = updated.replace(
          javaReturnRe,
          '$1\n      packages.add(new ManadrainOcrFrameProcessorPluginPackage());',
        );
      }
    } else {
      const kotlinApplyRe = /(PackageList\(this\)\.packages\.apply\s*\{)/;
      const kotlinGetPackagesRe = /(val\s+packages\s*=\s*PackageList\(this\)\.packages)/;
      if (kotlinApplyRe.test(updated)) {
        updated = updated.replace(
          kotlinApplyRe,
          '$1\n              add(ManadrainOcrFrameProcessorPluginPackage())',
        );
      } else if (kotlinGetPackagesRe.test(updated)) {
        updated = updated.replace(
          kotlinGetPackagesRe,
          '$1\n            packages.add(ManadrainOcrFrameProcessorPluginPackage())',
        );
      }
    }
  }

  // Guard `:crash` process from initializing SoLoader/NewArch/Expo and install
  // JVM crash handler + default OkHttp User-Agent at the earliest possible point
  // in MainApplication.onCreate().
  if (language !== 'java') {
    if (!updated.includes('ManadrainCrashReportActivity.isCrashProcess(this)')) {
      updated = updated.replace(
        /(override\s+fun\s+onCreate\(\)\s*\{\s*\n\s*super\.onCreate\(\))/,
        '$1\n    if (ManadrainCrashReportActivity.isCrashProcess(this)) {\n      return\n    }\n    ManadrainDiagnosticsModule.installCrashHandlerInternal(this)\n    ManadrainHttpClientSetup.installDefaultUserAgent(this)',
      );
      updated = updated.replace(
        /(override\s+fun\s+onConfigurationChanged\([^)]*\)\s*\{\s*\n\s*super\.onConfigurationChanged\([^)]*\))/,
        '$1\n    if (ManadrainCrashReportActivity.isCrashProcess(this)) {\n      return\n    }',
      );
    } else if (!updated.includes('ManadrainHttpClientSetup.installDefaultUserAgent(this)')) {
      updated = updated.replace(
        /(ManadrainDiagnosticsModule\.installCrashHandlerInternal\(this\))/,
        '$1\n    ManadrainHttpClientSetup.installDefaultUserAgent(this)',
      );
    }
  }

  return updated;
}

function buildShortcutsXml(androidPackage) {
  return `<?xml version="1.0" encoding="utf-8"?>
<shortcuts xmlns:android="http://schemas.android.com/apk/res/android">
  <shortcut
    android:shortcutId="crash_logs"
    android:enabled="true"
    android:icon="@mipmap/ic_launcher"
    android:shortcutShortLabel="@string/shortcut_crash_logs_short"
    android:shortcutLongLabel="@string/shortcut_crash_logs_long">
    <intent
      android:action="android.intent.action.VIEW"
      android:targetPackage="${androidPackage}"
      android:targetClass="${CRASH_ACTIVITY_CLASS}" />
  </shortcut>
</shortcuts>
`;
}

function upsertStringResource(resources, name, value) {
  if (!resources.string) {
    resources.string = [];
  }
  const existing = resources.string.find((item) => item?.$?.name === name);
  if (existing) {
    existing._ = value;
  } else {
    resources.string.push({
      $: { name },
      _: value,
    });
  }
}

function withAndroidOcrPlugin(config) {
  config = withAppBuildGradle(config, (mod) => {
    if (mod.modResults.language === 'groovy' || mod.modResults.language === 'kt') {
      mod.modResults.contents = addMlKitDependency(mod.modResults.contents);
    }
    return mod;
  });

  config = withStringsXml(config, (mod) => {
    const resources = mod.modResults.resources || (mod.modResults.resources = {});
    upsertStringResource(resources, 'shortcut_crash_logs_short', 'Crash Logs');
    upsertStringResource(
      resources,
      'shortcut_crash_logs_long',
      'View ManaDrain Crash Logs',
    );
    return mod;
  });

  config = withAndroidManifest(config, (mod) => {
    const manifest = mod.modResults.manifest;
    const application = manifest?.application?.[0];
    if (!application) {
      return mod;
    }

    if (!Array.isArray(application.activity)) {
      application.activity = [];
    }

    // 1. Attach static launcher shortcuts meta-data to MainActivity
    const mainActivity = application.activity.find(
      (act) =>
        act?.$?.['android:name'] === '.MainActivity' ||
        String(act?.$?.['android:name'] || '').endsWith('.MainActivity'),
    );
    if (mainActivity) {
      if (!Array.isArray(mainActivity['meta-data'])) {
        mainActivity['meta-data'] = [];
      }
      const hasShortcutsMeta = mainActivity['meta-data'].some(
        (m) => m?.$?.['android:name'] === 'android.app.shortcuts',
      );
      if (!hasShortcutsMeta) {
        mainActivity['meta-data'].push({
          $: {
            'android:name': 'android.app.shortcuts',
            'android:resource': '@xml/shortcuts',
          },
        });
      }
    }

    // 2. Register isolated :crash recovery Activity
    const hasCrashActivity = application.activity.some(
      (act) => act?.$?.['android:name'] === CRASH_ACTIVITY_CLASS,
    );
    if (!hasCrashActivity) {
      application.activity.push({
        $: {
          'android:name': CRASH_ACTIVITY_CLASS,
          'android:process': ':crash',
          'android:exported': 'true',
          'android:label': '@string/shortcut_crash_logs_short',
          'android:theme': '@android:style/Theme.DeviceDefault.NoActionBar',
          'android:launchMode': 'singleTop',
          'android:excludeFromRecents': 'false',
        },
      });
    }

    return mod;
  });

  config = withDangerousMod(config, [
    'android',
    async (mod) => {
      const projectRoot = mod.modRequest.projectRoot;
      const srcDir = path.join(
        projectRoot,
        'modules',
        'manadrain-ocr',
        'android',
        'src',
        'main',
        'java',
        'com',
        'manadrain',
        'ocr',
      );
      const destDir = path.join(
        mod.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'java',
        'com',
        'manadrain',
        'ocr',
      );

      fs.mkdirSync(destDir, { recursive: true });
      for (const file of ANDROID_FILES) {
        const from = path.join(srcDir, file);
        const to = path.join(destDir, file);
        if (fs.existsSync(from)) {
          fs.copyFileSync(from, to);
        }
      }

      // Write static Android launcher shortcuts XML (`res/xml/shortcuts.xml`)
      const androidPackage =
        (mod.android && mod.android.package) || 'com.manadrain.app';
      const xmlDir = path.join(
        mod.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'xml',
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, 'shortcuts.xml'),
        buildShortcutsXml(androidPackage),
        'utf8',
      );

      return mod;
    },
  ]);

  config = withMainApplication(config, (mod) => {
    mod.modResults.contents = registerPackageInMainApplication(
      mod.modResults.contents,
      mod.modResults.language,
    );
    return mod;
  });

  return config;
}

function withIosOcrPlugin(config) {
  config = withDangerousMod(config, [
    'ios',
    async (mod) => {
      const projectRoot = mod.modRequest.projectRoot;
      const projectName = mod.modRequest.projectName || 'ManaDrain';
      const srcDir = path.join(projectRoot, 'modules', 'manadrain-ocr', 'ios');
      const destDir = path.join(
        mod.modRequest.platformProjectRoot,
        projectName,
        'ManadrainOcr',
      );

      fs.mkdirSync(destDir, { recursive: true });
      for (const file of IOS_FILES) {
        const from = path.join(srcDir, file);
        const to = path.join(destDir, file);
        if (fs.existsSync(from)) {
          fs.copyFileSync(from, to);
        }
      }
      return mod;
    },
  ]);

  config = withXcodeProject(config, (mod) => {
    const xcodeProject = mod.modResults;
    const projectName = mod.modRequest.projectName || 'ManaDrain';
    const firstTarget = xcodeProject.getFirstTarget();
    const targetUuid = firstTarget && firstTarget.uuid;

    if (!targetUuid) {
      return mod;
    }

    const groupName = 'ManadrainOcr';
    const projectGroupKey = xcodeProject.findPBXGroupKey({ name: projectName });
    const parentGroupKey =
      projectGroupKey || xcodeProject.getFirstProject().firstProject.mainGroup;
    const parentGroupObj = parentGroupKey
      ? xcodeProject.getPBXGroupByKey(parentGroupKey)
      : null;
    const rawParentPath =
      parentGroupObj && typeof parentGroupObj.path === 'string'
        ? parentGroupObj.path.replace(/^"|"$/g, '')
        : '';
    const groupPath =
      rawParentPath === projectName ? groupName : `${projectName}/${groupName}`;

    let groupKey = xcodeProject.findPBXGroupKey({ name: groupName });
    if (!groupKey) {
      const created = xcodeProject.addPbxGroup([], groupName, groupPath);
      groupKey = created.uuid;
      if (parentGroupKey) {
        xcodeProject.addToPbxGroup(groupKey, parentGroupKey);
      }
    }

    for (const file of IOS_FILES) {
      if (!xcodeProject.hasFile(file)) {
        xcodeProject.addSourceFile(file, { target: targetUuid }, groupKey);
      }
    }

    return mod;
  });

  return config;
}

function withManadrainOcr(config) {
  config = withAndroidOcrPlugin(config);
  config = withIosOcrPlugin(config);
  return config;
}

module.exports = withManadrainOcr;
module.exports.addMlKitDependency = addMlKitDependency;
module.exports.registerPackageInMainApplication = registerPackageInMainApplication;
module.exports.buildShortcutsXml = buildShortcutsXml;
