import { App } from '@modelcontextprotocol/ext-apps';
const app = new App({ name: 'harness-lite-home', version: '0.1.0' }, { availableDisplayModes: ['fullscreen'] });
app.connect().then(() => { console.info('工作台宿主握手完成'); document.getElementById('status').textContent = '已连接宿主'; }).catch((e) => { console.error('工作台宿主连接失败', e); document.getElementById('status').textContent = '连接失败: ' + String(e); });
window.__app = app;
