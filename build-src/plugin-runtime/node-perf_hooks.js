// Node `node:perf_hooks` shim.
const now =
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? () => performance.now()
    : () => Date.now();
const timeOrigin =
  typeof performance !== 'undefined' && typeof performance.timeOrigin === 'number' ? performance.timeOrigin : Date.now();
const performanceShim = { now, timeOrigin };
const api = { performance: performanceShim };
export { performanceShim as performance };
export default api;