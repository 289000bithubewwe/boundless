import { runtime } from './bridge.js';
import { platform } from './platform-workbench.js';
import { startApp } from './app.js';

runtime.local = false;
runtime.platform = platform;

startApp().catch((err) => {
  console.error('boundlss 工作台启动失败：', err);
  const el = document.getElementById('app');
  if (el) {
    el.innerHTML = '<div class="boot-fatal"><h1>boundlss 工作台启动失败</h1><p>请关闭后重新打开工作台；如果问题持续存在，请检查豆包客户端版本。</p></div>';
  }
});