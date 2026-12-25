// Node `node:os` shim — points at boundlss' plugin sandbox.
function env() {
  return globalThis.__BOUNDLSS_PLUGIN_ENV__ || {};
}
function homedir() {
  return env().sandboxHome || 'C:\\boundlss-plugin-sandbox\\home';
}
function tmpdir() {
  const e = env();
  return e.sandboxTmp || (homedir().replace(/\\+$/, '') + '\\..\\tmp');
}
const api = {
  EOL: '\r\n',
  homedir,
  tmpdir,
  platform: () => 'win32',
  type: () => 'Windows_NT',
  arch: () => 'x64',
  release: () => '10.0.0',
  version: () => 'boundlss',
  endianness: () => 'LE',
  hostname: () => 'boundlss',
  cpus: () => {
    const n = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    return Array.from({ length: Math.min(n, 16) }, () => ({}));
  },
  totalmem: () => 16 * 1024 * 1024 * 1024,
  freemem: () => 8 * 1024 * 1024 * 1024,
  networkInterfaces: () => ({}),
  userInfo: () => ({ username: 'boundlss', homedir: homedir(), shell: null }),
  constants: {},
};
export { homedir, tmpdir };
export default api;