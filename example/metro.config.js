// Resolves @tollwall/react-native to the SDK source one folder up (its "react-native" field points
// at src/index.ts), and makes the SDK use this app's React and React Native, never the copies in
// the SDK's own node_modules.
const { getDefaultConfig } = require('expo/metro-config');
const path = require('path');

const root = path.resolve(__dirname, '..');
const config = getDefaultConfig(__dirname);

config.watchFolders = [root];
config.resolver.nodeModulesPaths = [path.join(__dirname, 'node_modules')];
config.resolver.extraNodeModules = { '@tollwall/react-native': root };
const esc = (p) => p.replace(/[/\\.]/g, '\\$&');
config.resolver.blockList = [
  new RegExp('^' + esc(path.join(root, 'node_modules')) + '/.*'),
  new RegExp('^' + esc(path.join(root, 'lib')) + '/.*'),
];

module.exports = config;
