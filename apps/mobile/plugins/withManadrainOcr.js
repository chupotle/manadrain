/**
 * Expo Config Plugin for ManaDrain's thin native dual-ROI OCR VisionCamera v4
 * Frame Processor Plugin (`"scanCardRois"`).
 *
 * Android:
 * - Adds `com.google.mlkit:text-recognition:16.0.1` to `android/app/build.gradle`
 * - Copies Kotlin plugin files into `android/app/src/main/java/com/manadrain/ocr/`
 * - Registers `ManadrainOcrFrameProcessorPluginPackage()` in `MainApplication.kt` (or `.java`)
 *
 * iOS:
 * - Copies Swift + Objective-C plugin files into `ios/<projectName>/ManadrainOcr/`
 * - Adds them idempotently to the main Xcode target's Sources build phase
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  withAppBuildGradle,
  withDangerousMod,
  withMainApplication,
  withXcodeProject,
} = require('expo/config-plugins');

const MLKIT_DEPENDENCY = 'com.google.mlkit:text-recognition:16.0.1';
const KOTLIN_PACKAGE_IMPORT = 'com.manadrain.ocr.ManadrainOcrFrameProcessorPluginPackage';
const ANDROID_FILES = [
  'ManadrainOcrFrameProcessorPlugin.kt',
  'ManadrainOcrFrameProcessorPluginPackage.kt',
  'ManadrainCatalogIoModule.kt',
];
const IOS_FILES = [
  'ManadrainOcrFrameProcessorPlugin.swift',
  'ManadrainOcrFrameProcessorPlugin.m',
  'ManadrainCatalogIoModule.swift',
  'ManadrainCatalogIoModule.m',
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

function registerPackageInMainApplication(contents, language) {
  let updated = contents;

  if (!updated.includes(KOTLIN_PACKAGE_IMPORT)) {
    const importStatement =
      language === 'java'
        ? `import ${KOTLIN_PACKAGE_IMPORT};`
        : `import ${KOTLIN_PACKAGE_IMPORT}`;
    updated = updated.replace(
      /^(package\s+[^\n]+\n)/m,
      `$1\n${importStatement}\n`,
    );
  }

  if (updated.includes('ManadrainOcrFrameProcessorPluginPackage()') ||
      updated.includes('new ManadrainOcrFrameProcessorPluginPackage()')) {
    return updated;
  }

  if (language === 'java') {
    const javaReturnRe = /(List<ReactPackage>\s+packages\s*=\s*new\s+PackageList\(this\)\.getPackages\(\);)/;
    if (javaReturnRe.test(updated)) {
      return updated.replace(
        javaReturnRe,
        '$1\n      packages.add(new ManadrainOcrFrameProcessorPluginPackage());',
      );
    }
    return updated;
  }

  // Standard Expo SDK 53 Kotlin MainApplication.kt:
  // PackageList(this).packages.apply {
  //   // Packages that cannot be autolinked yet can be added manually here, for example:
  //   // add(MyReactNativePackage())
  // }
  const kotlinApplyRe = /(PackageList\(this\)\.packages\.apply\s*\{)/;
  if (kotlinApplyRe.test(updated)) {
    return updated.replace(
      kotlinApplyRe,
      '$1\n              add(ManadrainOcrFrameProcessorPluginPackage())',
    );
  }

  // Fallback for alternative Kotlin getPackages() style
  const kotlinGetPackagesRe = /(val\s+packages\s*=\s*PackageList\(this\)\.packages)/;
  if (kotlinGetPackagesRe.test(updated)) {
    return updated.replace(
      kotlinGetPackagesRe,
      '$1\n            packages.add(ManadrainOcrFrameProcessorPluginPackage())',
    );
  }

  return updated;
}

function withAndroidOcrPlugin(config) {
  config = withAppBuildGradle(config, (mod) => {
    if (mod.modResults.language === 'groovy' || mod.modResults.language === 'kt') {
      mod.modResults.contents = addMlKitDependency(mod.modResults.contents);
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
