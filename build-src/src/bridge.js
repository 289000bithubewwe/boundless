// runtime bridge shared between entry points and app modules
export const runtime = {
  local: false,
  platform: null,
  app: null,
  hostCapabilities: null,
};

export function isLocal() {
  return runtime.local === true;
}