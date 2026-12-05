const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
const shared = path.resolve(__dirname, '../mobile');
config.watchFolders = [shared];
config.resolver.nodeModulesPaths = [path.join(__dirname, 'node_modules')];
// Symlinked shared files resolve their packages from this app, including nested dependencies.
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === 'expo-router/_ctx') {
    return { type: 'sourceFile', filePath: path.join(__dirname, 'router-context.js') };
  }
  const originModulePath = context.originModulePath.startsWith(shared + path.sep)
    ? path.join(__dirname, path.relative(shared, context.originModulePath))
    : context.originModulePath;
  return context.resolveRequest({ ...context, originModulePath }, moduleName, platform);
};
module.exports = config;
