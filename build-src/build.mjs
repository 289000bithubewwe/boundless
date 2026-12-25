import { build } from 'esbuild';
import { mkdir, copyFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const srcDir = path.join(here, 'src');
const wbWeb = path.join(root, 'harness-lite-workbench', 'com.doubao', 'workbench', 'web');
const localDir = path.join(here, 'desktop', 'web');

await mkdir(wbWeb, { recursive: true });
await mkdir(localDir, { recursive: true });

const common = {
  bundle: true,
  format: 'iife',
  minify: true,
  target: ['es2020'],
  charset: 'utf8',
  legalComments: 'none',
  logLevel: 'warning',
  define: { 'process.env.NODE_ENV': '"production"' },
};

const wbOut = path.join(wbWeb, 'home.js');
await build({ ...common, define: { ...common.define, __BOUNDLSS_PLUGIN_DESKTOP__: 'false' }, entryPoints: [path.join(srcDir, 'main-workbench.js')], outfile: wbOut });
const localOut = path.join(localDir, 'app.js');
await build({ ...common, define: { ...common.define, __BOUNDLSS_PLUGIN_DESKTOP__: 'true' }, entryPoints: [path.join(srcDir, 'main-local.js')], outfile: localOut });

await copyFile(path.join(here, 'styles.css'), path.join(wbWeb, 'app.css'));
await copyFile(path.join(here, 'styles.css'), path.join(localDir, 'app.css'));

const sizes = await Promise.all([stat(wbOut), stat(localOut)]);
console.log(`built workbench home.js  ${(sizes[0].size / 1024).toFixed(1)} KB -> ${wbOut}`);
console.log(`built local app.js        ${(sizes[1].size / 1024).toFixed(1)} KB -> ${localOut}`);