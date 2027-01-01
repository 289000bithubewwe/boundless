// Packs all bundled open-source skills/knowledge files into a single
// zero-dependency binary archive embedded into the Rust executable.
// Layout: "BNDPACK1\n" + repeat( "<rel/path>\t<byte-size>\n" + bytes + "\n" )
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, 'resources', 'packs');
const outDir = path.join(here, 'rust', 'resources');
const outPack = path.join(outDir, 'packs.pack');
const outIndex = path.join(here, 'resources', 'packs-index.json');

async function walk(dir, base = dir) {
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(full, base)));
    else if (e.isFile()) out.push(full);
  }
  return out;
}

const files = (await walk(root)).sort((a, b) => a.localeCompare(b));
const chunks = [Buffer.from('BNDPACK1\n', 'utf8')];
const index = [];
let total = 0;
for (const file of files) {
  const rel = path.relative(root, file).replace(/\\/g, '/');
  const data = await fs.readFile(file);
  const header = Buffer.from(`${rel}\t${data.length}\n`, 'utf8');
  chunks.push(header, data, Buffer.from('\n', 'utf8'));
  total += data.length;
  index.push({ path: rel, bytes: data.length });
}
await fs.mkdir(outDir, { recursive: true });
await fs.writeFile(outPack, Buffer.concat(chunks));
await fs.writeFile(outIndex, JSON.stringify({ version: 1, fileCount: files.length, bytes: total, generatedAt: new Date().toISOString(), files: index }, null, 2));
console.log(`[packs] ${files.length} files, ${(total / 1024 / 1024).toFixed(2)} MiB -> ${path.relative(here, outPack)}`);