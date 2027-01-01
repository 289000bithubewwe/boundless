import { runtime } from './bridge.js';
import { state, mergeSkillCatalog } from './state.js';
import { mount, appActions } from './events.js';

export async function startApp() {
  const platform = runtime.platform;
  if (!platform) throw new Error('平台适配器尚未加载');
  const desktopWindow = typeof window !== 'undefined' && window.__BOUNDLSS_DESKTOP__ === true;
  if (desktopWindow) {
    try { document.documentElement.classList.add('desktop-window'); } catch { /* ignore */ }
  }
  let conn = { ok: false, error: '未连接' };
  try {
    conn = (await platform.connect()) || { ok: true };
  } catch (err) {
    conn = { ok: false, error: err?.message || String(err) };
    console.error('[boundlss] 平台连接失败：', err);
  }
  runtime.conn = conn;
  try {
    platform.hydrate?.();
  } catch (err) {
    console.warn('[boundlss] 恢复本地数据失败：', err);
  }
  try {
    const host = String(window.location?.hostname || '');
    if (desktopWindow || host === '127.0.0.1' || host === 'localhost') {
      const res = await fetch('/api/skills/list', { headers: { 'X-Boundlss-Local': '1' } });
      if (res.ok) {
        const data = await res.json();
        mergeSkillCatalog(Array.isArray(data?.bundled) ? data.bundled : []);
        mergeSkillCatalog(Array.isArray(data?.installed) ? data.installed : []);
        state.skillPacks = data?.packs && typeof data.packs === 'object' ? data.packs : null;
      }
    }
  } catch (err) {
    console.warn('[boundlss] 技能知识包加载失败：', err);
  }
  try {
    // On narrow screens (including the host simulator) the inspector starts closed so the chat keeps full width.
    if (window.innerWidth < 1040) state.ui.inspectorOpen = false;
  } catch {
    /* ignore */
  }
  const mode = platform.kind || (runtime.local ? 'local' : 'workbench');
  try {
    document.documentElement.classList.add(mode === 'workbench' ? 'platform-workbench' : 'platform-local');
    document.body.classList.add(mode === 'workbench' ? 'platform-workbench' : 'platform-local');
  } catch {
    /* ignore */
  }
  const appEl = document.getElementById('app');
  const modalEl = document.getElementById('modal-root');
  const toastEl = document.getElementById('toast-root');
  const api = mount(appEl, modalEl, toastEl);
  if (desktopWindow) setupDesktopWindow();
  for (const s of state.skills) {
    if (s.prerequisite && s.prerequisite.ready === false) {
      console.info(`[boundlss] 技能 /${s.command} 需要配置：${(s.prerequisite.env || []).join(', ') || '见技能说明'}`);
    }
  }
  runtime.ready = true;
  if (conn && conn.ok === false) {
    appActions.showToast('宿主握手失败：导入导出与外部链接等宿主能力可能不可用', 'warn', 5200);
  }
  return api;
}

function setupDesktopWindow() {
  try {
    const webview = window.chrome && window.chrome.webview;
    if (webview && typeof webview.addEventListener === 'function') {
      webview.addEventListener('message', (event) => {
        let data = event && event.data;
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch { return; }
        }
        if (!data || data.type !== 'window-state') return;
        const maximized = !!data.maximized;
        document.documentElement.classList.toggle('window-maximized', maximized);
        document.querySelectorAll('[data-action="window-maximize"]').forEach((btn) => {
          const label = maximized ? '还原' : '最大化';
          btn.setAttribute('title', label);
          btn.setAttribute('aria-label', label);
        });
      });
    }
    if (webview && typeof webview.postMessage === 'function') {
      webview.postMessage(JSON.stringify({ type: 'window-ready' }));
    }
  } catch {
    /* ignore */
  }
}