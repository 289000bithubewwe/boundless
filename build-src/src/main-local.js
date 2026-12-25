import { runtime } from './bridge.js';
import { platform } from './platform-local.js';
import { startApp } from './app.js';

runtime.local = true;
runtime.platform = platform;

startApp().catch((err) => {
  console.error('boundlss 本地版启动失败：', err);
  const el = document.getElementById('app');
  if (el) {
    el.innerHTML = '<div class="boot-fatal"><h1>boundlss 启动失败</h1><p>请刷新页面重试；如果问题持续存在，请通过 start-boundlss.cmd 重新启动本地服务。</p></div>';
  }
});