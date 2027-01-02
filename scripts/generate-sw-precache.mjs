import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distDir = path.resolve(__dirname, '../dist');
const assetsDir = path.join(distDir, 'assets');
const swPath = path.join(distDir, 'sw.js');

if (!fs.existsSync(swPath)) {
  console.warn('generate-sw-precache: dist/sw.js not found, skipping.');
  process.exit(0);
}

const buildAssets = fs.existsSync(assetsDir)
  ? fs
      .readdirSync(assetsDir)
      .filter((name) => !name.endsWith('.map'))
      .sort()
      .map((name) => `./assets/${name}`)
  : [];

const coreFilesToHash = ['index.html', 'manifest.webmanifest', 'theme-init.js', 'icon.svg'];
const digest = crypto.createHash('sha256').update(buildAssets.join('|'));
for (const file of coreFilesToHash) {
  const fullPath = path.join(distDir, file);
  if (fs.existsSync(fullPath)) {
    digest.update(`|${file}:`).update(fs.readFileSync(fullPath));
  }
}
const hash = digest.digest('hex').slice(0, 8);

let sw = fs.readFileSync(swPath, 'utf8');
sw = sw.replace(
  /const CACHE_NAME = 'trip-pocket-guide-shell-[^']+';/,
  `const CACHE_NAME = 'trip-pocket-guide-shell-${hash}';`
);
sw = sw.replace(
  /\/\* __PRECACHE_MANIFEST_START__ \*\/[\s\S]*?\/\* __PRECACHE_MANIFEST_END__ \*\//,
  `/* __PRECACHE_MANIFEST_START__ */\nconst BUILD_ASSETS = ${JSON.stringify(buildAssets, null, 2)};\n/* __PRECACHE_MANIFEST_END__ */`
);

fs.writeFileSync(swPath, sw, 'utf8');
console.log(`generate-sw-precache: injected ${buildAssets.length} asset(s) with cache version ${hash}`);
