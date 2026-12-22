const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const monorepoRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);

// Watch workspace packages (e.g. packages/core) in the pnpm monorepo
config.watchFolders = [monorepoRoot];

// Resolve packages from both apps/mobile/node_modules and root node_modules
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(monorepoRoot, 'node_modules'),
];

// Enable package.json `exports` ("react-native" condition) & pnpm symlinks
config.resolver.unstable_enablePackageExports = true;
config.resolver.unstable_enableSymlinks = true;

// Remap NodeNext relative `.js` specifiers inside `.ts`/`.tsx` workspace files
// (e.g. `packages/core/src/index.ts` -> `./types/index.js`) so Metro resolves `.ts`/`.tsx`.
const prevResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const resolve = prevResolveRequest ?? context.resolveRequest;
  if (
    moduleName.startsWith('.') &&
    moduleName.endsWith('.js') &&
    /\.(?:ts|tsx)$/.test(context.originModulePath)
  ) {
    try {
      return resolve(context, moduleName, platform);
    } catch {
      return resolve(context, moduleName.slice(0, -3), platform);
    }
  }
  return resolve(context, moduleName, platform);
};

module.exports = config;
