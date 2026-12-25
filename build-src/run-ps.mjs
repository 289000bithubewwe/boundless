// Cross-environment PowerShell launcher for npm scripts.
// Prefers pwsh / powershell from PATH, then the standard Windows PowerShell path.
// Usage: node run-ps.mjs <script.ps1> [args...]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const script = process.argv[2];
if (!script) {
  console.error('usage: node run-ps.mjs <script.ps1> [args...]');
  process.exit(2);
}
const args = process.argv.slice(3);
const here = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.resolve(here, script);
if (!fs.existsSync(scriptPath)) {
  console.error(`PowerShell script not found: ${scriptPath}`);
  process.exit(2);
}

const candidates = [];
if (process.env.BOUNDLSS_PWSH) candidates.push(process.env.BOUNDLSS_PWSH);
candidates.push('pwsh.exe', 'pwsh', 'powershell.exe', 'powershell');
const sysRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
candidates.push(
  path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe')
);

for (const exe of candidates) {
  if (exe.includes('\\') || exe.includes('/')) {
    if (!fs.existsSync(exe)) continue;
  }
  const result = spawnSync(exe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args], {
    stdio: 'inherit',
  });
  if (result.error && result.error.code === 'ENOENT') continue;
  if (result.error) {
    console.error(`failed to launch ${exe}: ${result.error.message}`);
    process.exit(1);
  }
  process.exit(result.status === null ? 1 : result.status);
}
console.error('No PowerShell executable found. Install PowerShell 7 or set BOUNDLSS_PWSH.');
process.exit(1);