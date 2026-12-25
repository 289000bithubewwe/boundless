import { App } from '@modelcontextprotocol/ext-apps';
import { runtime } from './bridge.js';
import { state, APP_NAME, APP_VERSION } from './state.js';

let hostApp = null;

function safeUriName(filename) {
  return String(filename || 'boundlss-backup.json').replace(/[^a-zA-Z0-9._-]/g, '_');
}

export const platform = {
  kind: 'workbench',
  async connect() {
    runtime.local = false;
    runtime.platform = platform;
    runtime.hostCapabilities = null;
    hostApp = new App({ name: 'boundlss-workbench', version: APP_VERSION }, { availableDisplayModes: ['fullscreen'] });
    runtime.hostApp = hostApp;
    try {
      await hostApp.connect();
      try {
        runtime.hostCapabilities = hostApp.getHostCapabilities() || null;
      } catch {
        runtime.hostCapabilities = null;
      }
      console.info('boundlss 工作台宿主握手完成');
      return { ok: true, mode: 'workbench' };
    } catch (err) {
      runtime.hostError = err?.message || String(err);
      console.error('boundlss 工作台宿主连接失败：', err);
      return { ok: false, mode: 'workbench', error: runtime.hostError };
    }
  },
  hydrate() {
    state.settings.rememberKeys = false;
    state.ui.inspectorOpen = false;
    return false;
  },
  onStateChange() {},
  saveNow() {
    return false;
  },
  clearSecrets() {
    if (state.settings) {
      state.settings.apiKey = '';
      state.settings.githubToken = '';
    }
    return true;
  },
  resetStorage() {},
  async proxyFetch() {
    throw new Error('工作台版不支持本地代理，请使用预设服务商或自定义接口的本地部署版');
  },
  async openExternal(url) {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) return { isError: true, error: '仅支持打开 https 链接' };
    try {
      if (!hostApp) throw new Error('宿主尚未完成握手');
      const res = await hostApp.openLink({ url: u });
      if (res && res.isError) return { isError: true, error: '宿主拒绝了打开链接请求' };
      return { ok: true };
    } catch (err) {
      return { isError: true, error: err?.message || '无法打开链接' };
    }
  },
  async downloadText(filename, mimeType, text) {
    try {
      if (!hostApp) throw new Error('宿主尚未完成握手');
      const name = safeUriName(filename);
      const res = await hostApp.downloadFile({
        contents: [
          {
            type: 'resource',
            resource: {
              uri: `file:///${name}`,
              mimeType: mimeType || 'application/json',
              text: String(text ?? ''),
            },
          },
        ],
      });
      if (res && res.isError) return { isError: true, error: '宿主拒绝了下载请求' };
      return { ok: true, result: res };
    } catch (err) {
      return { isError: true, error: err?.message || '宿主下载不可用' };
    }
  },
  getStorageStats() {
    return { available: false, bytes: 0, savedAt: 0, error: '', storageKey: '' };
  },
};

export default platform;