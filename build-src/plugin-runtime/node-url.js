// Node `node:url` + `node:perf_hooks` minimal shims are split across two files;
// this file covers `node:url`.
const URLImpl = globalThis.URL;
const URLSearchParamsImpl = globalThis.URLSearchParams;

function fileURLToPath(input) {
  const url = typeof input === 'string' ? new URLImpl(input) : input;
  let pathname = decodeURIComponent(url.pathname || '');
  if (/^\/[a-zA-Z]:/.test(pathname)) pathname = pathname.slice(1);
  return pathname.replace(/\//g, '\\');
}

function pathToFileURL(p) {
  let s = String(p || '').replace(/\\/g, '/');
  if (!s.startsWith('/')) s = '/' + s;
  return new URLImpl('file://' + encodeURI(s).replace(/#/g, '%23').replace(/\?/g, '%3F'));
}

const api = { URL: URLImpl, URLSearchParams: URLSearchParamsImpl, fileURLToPath, pathToFileURL };
export { URLImpl as URL, URLSearchParamsImpl as URLSearchParams, fileURLToPath, pathToFileURL };
export default api;