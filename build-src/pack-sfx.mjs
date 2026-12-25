// Pack boundlss-desktop into the embedded BLSF archive used by the Rust SFX installer.
// Format: "BLSF" | u32 LE count | count * [u16 LE nameLen | UTF-8 name (forward slashes) | u32 LE size | bytes]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const APP_DIR = path.join(ROOT, 'boundlss-desktop');
const OUT = path.join(__dirname, 'rust', 'sfx_payload.bin');

const names = ['boundlss.exe', 'WebView2Loader.dll', 'README.md'].filter((name) =>
  fs.existsSync(path.join(APP_DIR, name))
);
if (!names.includes('boundlss.exe')) throw new Error('boundlss-desktop/boundlss.exe missing');

const chunks = [];
const header = Buffer.alloc(8);
header.write('BLSF', 0, 'ascii');
header.writeUInt32LE(names.length, 4);
chunks.push(header);

let total = 8;
for (const name of names) {
  const data = fs.readFileSync(path.join(APP_DIR, name));
  const nameBuf = Buffer.from(name, 'utf8');
  const meta = Buffer.alloc(2 + nameBuf.length + 4);
  meta.writeUInt16LE(nameBuf.length, 0);
  nameBuf.copy(meta, 2);
  meta.writeUInt32LE(data.length, 2 + nameBuf.length);
  chunks.push(meta, data);
  total += meta.length + data.length;
  console.log(`  ${name}: ${data.length} bytes`);
}
fs.writeFileSync(OUT, Buffer.concat(chunks));
console.log(`wrote ${OUT} (${total} bytes, ${names.length} files)`);