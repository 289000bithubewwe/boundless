import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const WB = path.join(ROOT, 'harness-lite-workbench');
const WB_WEB = path.join(WB, 'com.doubao', 'workbench', 'web');
const DESKTOP_WEB = path.join(ROOT, 'build-src', 'desktop', 'web');
const RUST_SRC = path.join(ROOT, 'build-src', 'rust', 'src');
const DESKTOP_RS = path.join(RUST_SRC, 'desktop.rs');
const WEBVIEW_RS = path.join(RUST_SRC, 'webview.rs');
const SERVER_RS = path.join(RUST_SRC, 'server.rs');
const PROXY_RS = path.join(RUST_SRC, 'proxy.rs');
const DESKTOP_OUT = path.join(ROOT, 'boundlss-desktop');
const SRC_DIR = path.join(ROOT, 'build-src', 'src');
const OLD_LOCAL = path.join(ROOT, 'boundlss-local');

function read(p) {
  return fs.readFileSync(p, 'utf8');
}

test('static: workbench package manifest, HTML, CSP, assets and icon are valid', () => {
  const manifestPath = path.join(WB, 'com.doubao', 'workbench', 'manifest.json');
  const manifest = JSON.parse(read(manifestPath));
  assert.equal(manifest.schemaVersion, '1.0');
  assert.match(manifest.additionalContext, /boundlss/);
  assert.match(manifest.additionalContext, /API Key/);
  assert.match(manifest.additionalContext, /GitHub/);
  assert.match(manifest.additionalContext, /子智能体/);
  assert.match(manifest.additionalContext, /压缩/);
  const entry = manifest.reconfig.home.entrypoint;
  assert.equal(manifest.reconfig.home.mode, 'takeover');
  assert.equal(entry.type, 'global');
  assert.equal(entry.target.type, 'html');
  const htmlCfg = entry.target.html;
  assert.equal(htmlCfg.path, 'web/home.html');
  assert.ok(htmlCfg.permissions && Object.prototype.hasOwnProperty.call(htmlCfg.permissions, 'clipboardWrite'), 'clipboardWrite permission declared');
  assert.ok(Array.isArray(htmlCfg.csp.connectDomains));
  assert.ok(htmlCfg.csp.connectDomains.length >= 6 && htmlCfg.csp.connectDomains.length <= 32);
  for (const d of htmlCfg.csp.connectDomains) {
    assert.match(d, /^https:\/\/[a-z0-9.-]+$/i, `connectDomain must be https origin: ${d}`);
    assert.ok(!d.includes('*'), 'no wildcard connect domains');
  }
  for (const required of ['https://api.deepseek.com', 'https://api.github.com']) {
    assert.ok(htmlCfg.csp.connectDomains.includes(required), `missing CSP domain ${required}`);
  }

  const htmlPath = path.join(WB_WEB, 'home.html');
  const html = read(htmlPath);
  assert.ok(html.includes('<title>boundlss</title>'));
  assert.ok(html.includes('<div id="app"></div>'));
  assert.ok(html.includes('<link rel="stylesheet" href="./app.css">'));
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scripts.length, 1, 'exactly one script tag');
  assert.equal(scripts[0][2].trim(), '', 'no inline script');
  assert.match(scripts[0][1], /src="\.\/home\.js"/);
  assert.ok(!/https?:\/\//i.test(html), 'no external URLs in workbench HTML');
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'no inline event handlers');
  assert.ok(html.includes('content="light"'), 'light color scheme declared');

  // referenced relative assets exist, no inline styles in HTML
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/gi)].map((m) => m[1]);
  assert.ok(refs.length >= 2);
  for (const r of refs) {
    assert.ok(!/^(?:https?:)?\/\//i.test(r), `no external asset: ${r}`);
    assert.ok(!r.startsWith('/'), 'assets are relative');
    const asset = path.resolve(WB_WEB, r);
    assert.ok(fs.existsSync(asset), `asset exists: ${r}`);
  }
  const homeJs = read(path.join(WB_WEB, 'home.js'));
  const css = read(path.join(WB_WEB, 'app.css'));
  assert.ok(fs.statSync(path.join(WB_WEB, 'home.js')).size <= 10 * 1024 * 1024, 'home.js under 10MiB');
  assert.ok(homeJs.length > 100000);
  assert.ok(css.includes('--bg: #FCFCFD'), 'light UI token present');
  assert.ok(!/url\s*\(/i.test(css), 'CSS has no url()');
  assert.ok(!/@import/i.test(css), 'CSS has no @import');

  // workbench bundle must not use sandbox-forbidden storage/history/dialog APIs
  const forbidden = {
    'window.localStorage': /window\.localStorage\b/,
    'localStorage access': /localStorage\s*[.[]/,
    sessionStorage: /sessionStorage/,
    'document.cookie': /document\.cookie/,
    indexedDB: /indexedDB/,
    'history.pushState/replaceState': /history\.(?:pushState|replaceState)/,
    'window.open': /window\.open\s*\(/,
    alert: /[^A-Za-z0-9_]alert\s*\(/,
    confirm: /[^A-Za-z0-9_]confirm\s*\(/,
    prompt: /[^A-Za-z0-9_]prompt\s*\(/,
    eval: /[^A-Za-z0-9_]eval\s*\(/,
    'new Function': /new\s+Function\s*\(/,
    '<form>': /<form\b/i,
    'a.download=': /\.download\s*=/,
    createObjectURL: /createObjectURL\s*\(/,
    'local proxy': /\/api\/proxy/,
  };
  for (const [name, re] of Object.entries(forbidden)) {
    assert.ok(!re.test(homeJs), `workbench bundle uses forbidden API: ${name}`);
  }
  // localStorage may only appear inside Chinese explanatory copy, never as an access expression
  const lsMentions = [...homeJs.matchAll(/localStorage/g)].length;
  assert.ok(lsMentions <= 4, 'localStorage only referenced in explanatory copy');

  // plugin.json + project.json
  const plugin = JSON.parse(read(path.join(WB, 'plugin.json')));
  assert.equal(plugin.name, 'boundlss');
  assert.equal(plugin.name, plugin.name.toLowerCase());
  assert.equal(plugin.version, '1.0.0');
  assert.match(plugin.description, /boundlss/);
  assert.equal(plugin.extensions['com.doubao'].icon, './com.doubao/assets/icon.png');
  const project = JSON.parse(read(path.join(WB, 'project.json')));
  assert.equal(project.publicationType, 'PERSONAL');
  assert.equal(project.resourceType, 'workbench');
  const iconPath = path.join(WB, 'com.doubao', 'assets', 'icon.png');
  const icon = fs.readFileSync(iconPath);
  assert.equal(icon.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'icon is PNG');
  assert.ok(icon.length <= 500 * 1024, 'icon <= 500KB');
  const width = icon.readUInt32BE(16);
  const height = icon.readUInt32BE(20);
  assert.equal(width, 512);
  assert.equal(height, 512);
  // color type 6 = RGBA (transparent background)
  assert.equal(icon[25], 6, 'icon has alpha channel (RGBA)');
});

test('static: desktop deployment bundle, embedded assets, security invariants and README', () => {
  for (const name of ['index.html', 'app.js', 'app.css']) {
    assert.ok(fs.existsSync(path.join(DESKTOP_WEB, name)), `desktop web asset exists: ${name}`);
  }
  const html = read(path.join(DESKTOP_WEB, 'index.html'));
  assert.ok(html.includes('<title>boundlss · 本地智能工作台</title>'));
  assert.ok(html.includes('./app.css'));
  assert.ok(html.includes('./app.js'));
  assert.ok(!/https?:\/\//i.test(html), 'desktop HTML references no external URLs');
  assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), 'no inline script in desktop HTML');
  for (const r of [...html.matchAll(/(?:src|href)="([^"]+)"/gi)].map((m) => m[1])) {
    assert.ok(fs.existsSync(path.resolve(DESKTOP_WEB, r)), `desktop asset exists: ${r}`);
  }
  const js = read(path.join(DESKTOP_WEB, 'app.js'));
  assert.ok(js.includes('/api/proxy'), 'desktop app uses embedded local proxy');
  assert.ok(js.includes('localStorage'), 'desktop app persists in WebView2 localStorage');
  assert.ok(js.includes('桌面版'), 'desktop copy reflected in UI');
  assert.ok(js.length > 100000);
  const css = read(path.join(DESKTOP_WEB, 'app.css'));
  assert.ok(css.includes('--bg: #FCFCFD'), 'white UI token present');
  assert.match(css, /\.home-center\s*\{[^}]*flex:\s*1 0 auto/, 'home content never shrinks and clips the hero icon above the viewport');
  assert.match(css, /\.view-home\s*\{[^}]*overflow-y:\s*auto/, 'home page scrolls cleanly when content is taller than the window');
  assert.match(css, /\.new-chat-btn\s*\{[^}]*justify-content:\s*center/, 'new chat label is centered');
  assert.match(css, /\.new-chat-btn kbd\s*\{[^}]*background:\s*transparent/, 'new chat shortcut has transparent background');
  assert.match(css, /\.new-chat-btn kbd\s*\{[^}]*opacity:\s*0/, 'new chat shortcut hidden by default');
  assert.match(css, /\.new-chat-btn:hover kbd[^{]*\{[^}]*opacity:\s*1/, 'new chat shortcut shows on hover');
  assert.match(css, /\.toast-success\s*\{[^}]*background:\s*var\(--card\)/, 'success toast follows the card surface token');
  assert.ok(!/\.toast-success\s*\{[^}]*#054F31/.test(css), 'old dark green success toast removed');
  assert.match(css, /\.mode-menu\s*\{[^}]*background:\s*var\(--card\)/, 'mode dropdown uses card surface token');
  assert.ok(!css.includes('.mode-menu-sep'), 'old mode separator heading removed');
  assert.match(css, /\.new-session-mode\s*\{[^}]*background:\s*var\(--card\)/, 'new session mode modal uses card surface token');
  assert.match(css, /\.chat-mode-badge\s*\{[^}]*background:\s*var\(--soft\)/, 'locked chat mode badge styled');
  assert.ok(js.includes('data-action="choose-new-session-mode"'), 'one-time new session mode chooser exists');
  assert.ok(!js.includes('set-session-mode'), 'old chat topbar mode switch removed');
  assert.match(css, /\.model-option-tag\s*\{[^}]*background:\s*var\(--accent-soft\);[^}]*color:\s*var\(--accent\)/, 'model version badge follows theme accent');
  assert.match(css, /\.insp-tabs\s*\{[^}]*flex-wrap:\s*nowrap/, 'inspector tabs stay on one compact row instead of wrapping unevenly');
  assert.match(css, /\.insp-tab svg\s*\{[^}]*display:\s*none/, 'inspector tabs hide icons so every label fits in one row');
  assert.match(css, /\.insp-tabs\s*\{[^}]*overflow-x:\s*auto/, 'inspector tabs scroll horizontally when many plugins add tabs');
  assert.match(css, /\.plugin-report-upload\s*\{[^}]*border:[^;]*dashed/, 'workspace report panel has a visual upload dropzone');
  assert.match(css, /\.upload-drop\s*\{[^}]*border:[^;]*dashed/, 'workspace upload dropzone uses the visual dashed card style');
  assert.match(css, /\.chat-composer-wrap\s*\{[^}]*container-type:\s*inline-size/, 'chat composer enables container queries for the narrow inspector layout');
  assert.match(css, /@container chat-composer \(max-width: 520px\)[\s\S]*?\.chat-composer \.chat-tools\s*\{[^}]*flex:\s*1 0 100%/, 'narrow chat composer moves tools into one tidy full-width row');
  assert.match(css, /\.chat-composer \.composer-hints > \.hint-text\s*\{[^}]*display:\s*none/, 'narrow chat composer hides secondary hint to keep the footer on one line');
  assert.match(css, /\.perf-panel\s*\{[^}]*border-radius:\s*14px/, 'about settings includes the hot-core performance panel');
  const perfUi = read(path.join(ROOT, 'build-src', 'src', 'ui.js'));
  const perfEvents = read(path.join(ROOT, 'build-src', 'src', 'events.js'));
  assert.match(perfUi, /function renderPerfPanel\(/, 'UI renders the hot-core performance panel');
  assert.match(perfUi, /热核与启动性能/, 'performance panel title is visible in about settings');
  assert.match(perfEvents, /\/api\/perf\/bench/, 'performance panel can trigger the micro benchmark');
  assert.match(perfEvents, /\/api\/perf\/report/, 'performance panel loads the startup/perf report');
  assert.match(read(path.join(ROOT, 'README.md')), /\/api\/perf\/report/, 'README documents the perf report endpoint');
  assert.match(css, /html\.bg-themed \.mode-menu[^{]*\{[^}]*background:\s*var\(--menu-bg\)/, 'opened menus join the wheel palette');
  assert.match(css, /html\.bg-themed \.perm-menu[^{]*\{[^}]*background:\s*var\(--menu-bg\)/, 'permission menu joins the wheel palette');
  assert.match(css, /html\.bg-themed \.model-popover[^{]*\{[^}]*background:\s*var\(--menu-bg\)/, 'model popover joins the wheel palette');
  assert.match(css, /html\.bg-themed \.ws-menu[^{]*\{[^}]*background:\s*var\(--menu-bg\)/, 'workspace menu joins the wheel palette');
  assert.ok(js.includes('data-action="toggle-mode-menu"'), 'mode picker exists');
  assert.ok(js.includes('workspace-pick-folder'), 'workspace folder picker action exists');
  assert.match(css, /\.ws-menu\s*\{[^}]*background:\s*var\(--card\)/, 'workspace dropdown uses card surface token');
  assert.match(css, /\.app\.sidebar-collapsed\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/, 'collapsed sidebar uses single-column layout so main stays visible');
  assert.match(css, /\.app\s*\{[^}]*padding-top:\s*6px;[^}]*background:\s*#FFFFFF;/, 'app leaves a white top bar strip above the divider');
  assert.match(css, /\.main\s*\{[^}]*border-top:\s*1px solid var\(--border-soft\);/, 'main pane draws the full-width top divider at the bottom of the white strip');
  assert.match(css, /\.sidebar\s*\{[^}]*border-top:\s*1px solid var\(--border-soft\);[^}]*box-shadow:\s*inset 0 1px 0 var\(--border-soft\);/, 'sidebar continues the top divider and adds the soft inner edge seen in Doubao');
  assert.match(css, /\.sidebar\s*\{[^}]*background:\s*#F9F9F9;[^}]*border-right:\s*1px solid var\(--border-soft\)/, 'sidebar uses Doubao-like light gray surface and theme-aware divider');
  assert.match(css, /\.main\s*\{[^}]*background:\s*#FFFFFF/, 'main area uses pure white surface like Doubao');
  assert.match(css, /\.view-home\s*\{[^}]*background:\s*#FFFFFF/, 'home view stays pure white at the sidebar boundary');
  assert.match(css, /html\.desktop-window \.app\s*\{[^}]*padding-top:\s*36px;/, 'desktop window reserves a 36px custom title bar above the divider');
  assert.match(css, /html\.desktop-window \.win-titlebar\s*\{[^}]*display:\s*flex;[^}]*height:\s*36px;/, 'desktop custom title bar renders at 36px');
  assert.match(css, /\.win-ctl\s*\{[^}]*width:\s*46px;/, 'desktop window buttons keep 46px hit targets');
  assert.match(css, /\.win-ctl\.win-close:hover\s*\{[^}]*background:\s*#E81123;/, 'close button uses red hover state');
  assert.ok(js.includes('win-titlebar') && js.includes('data-action="window-maximize"'), 'custom desktop window buttons exist');
  assert.ok(js.includes('data-resize="topLeft"') && js.includes('data-resize="bottomRight"'), 'desktop resize handles exist');
  const events = read(path.join(SRC_DIR, 'events.js'));
  assert.ok(events.includes('window-control') && events.includes('window-resize') && events.includes('window-drag'), 'desktop window actions wired');
  assert.ok(read(WEBVIEW_RS).includes('put_AreDefaultContextMenusEnabled') || read(WEBVIEW_RS).includes('AreDefaultContextMenusEnabled') || /settings_put_bool\(settings,\s*14,\s*true\)/.test(read(WEBVIEW_RS)), 'native WebView2 context menu enabled for copy and paste');
  assert.ok(events.includes("document.addEventListener('contextmenu', onNativeContextMenu)"), 'native context menu is scoped to editable and message text');
  assert.ok(events.includes('.user-bubble, .msg-content, .msg-error, .reasoning-body, .tool-body, .md-pre, .md-code, .user-quote'), 'message bubbles are included in native copy targets');
  assert.match(css, /\.user-bubble,\s*\.msg-content[^{]*\{[^}]*user-select:\s*text/, 'bubbles allow native text selection');
  assert.match(css, /\.perm-opt-ic\s*\{[^}]*color:\s*var\(--text\)/, 'permission menu icons share one neutral ink color');
  assert.ok(!/\.perm-opt-(readOnly|workspaceWrite|fullAccess|autoReview)\s+\.perm-opt-ic/.test(css), 'permission menu icons no longer use per-tier accent colors');
  assert.match(css, /\.perm-btn\s*>\s*svg:first-child\s*\{[^}]*color:\s*var\(--text\)/, 'permission trigger icon matches the neutral menu icons');
  assert.match(css, /\.chat-timeline\s*\{[^}]*left:\s*12px/, 'chat navigation ticks sit in the left gutter like DeepSeek Harness');
  assert.match(css, /\.chat-timeline\s*\{[^}]*max-height:\s*min\(max\(0px,\s*calc\(var\(--chat-band,\s*100%\) - 64px\)\),\s*420px\)/, 'turn rail caps height and scrolls inside a 420px band');
  assert.match(css, /\.chat-tick-bar\s*\{[^}]*width:\s*20px;[^}]*height:\s*2px;[^}]*scaleX\(0\.6\)/, 'turn marks use DSH 20px tracks resting at 60%');
  assert.match(css, /\.chat-timeline-preview\s*\{[^}]*width:\s*300px;[^}]*max-height:\s*100px;[^}]*border-radius:\s*16px/, 'tick preview uses DSH compact 300px card');
  assert.match(css, /\.chat-timeline\.preview-open \.chat-timeline-preview[^{]*\{[^}]*display:\s*block/, 'tick preview shows on hover/focus');
  assert.ok(!/url\s*\(/i.test(css));
  assert.ok(!/@import/i.test(css));
  assert.equal(css, read(path.join(WB_WEB, 'app.css')), 'desktop and workbench CSS share the same build output');

  const desktopSrc = read(DESKTOP_RS);
  const webviewSrc = read(WEBVIEW_RS);
  const serverSrc = read(SERVER_RS);
  const proxySrc = read(PROXY_RS);
  assert.ok(desktopSrc.includes('core_add_context_menu') && webviewSrc.includes('filter_context_menu'), 'native context menu is trimmed in the Rust desktop host');
  assert.ok(webviewSrc.includes('is_cut') && webviewSrc.includes('is_copy') && webviewSrc.includes('is_paste') && webviewSrc.includes('remove_at'), 'editable context menu keeps only cut/copy/paste items');
  assert.ok(serverSrc.includes('仅允许转发到 https://') && serverSrc.includes('https-only'), 'proxy enforces https');
  assert.ok(proxySrc.includes('WINHTTP_FLAG_SECURE'), 'WinHTTP proxy uses TLS (https)');
  assert.ok(!/SECURITY_FLAG_IGNORE|WINHTTP_OPTION_SECURITY_FLAGS/i.test(proxySrc), 'TLS verification not disabled');
  assert.ok(serverSrc.includes('/api/health'));
  assert.ok(serverSrc.includes('4 * 1024 * 1024'), '4MB body limit present');
  assert.ok(desktopSrc.includes('open_external') && desktopSrc.includes('ShellExecuteW'), 'external links open via system default handler');
  assert.ok(desktopSrc.includes('pick-folder') && desktopSrc.includes('pick_folder') && desktopSrc.includes('SHBrowseForFolderW'), 'native folder picker bridge present');
  assert.ok(!/cmd\.exe/i.test(desktopSrc), 'no cmd.exe in desktop source');
  assert.ok(!desktopSrc.includes('SystemBrowser'), 'no system-browser launcher');
  assert.ok(!fs.existsSync(path.join(ROOT, 'build-src', 'desktop', 'Program.cs')), 'legacy C# desktop source removed');

  for (const name of ['boundlss.exe', 'WebView2Loader.dll', 'README.md']) {
    assert.ok(fs.existsSync(path.join(DESKTOP_OUT, name)), `desktop output exists: ${name}`);
  }
  for (const legacy of ['boundlss.exe.config', 'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll']) {
    assert.equal(fs.existsSync(path.join(DESKTOP_OUT, legacy)), false, `legacy desktop file removed: ${legacy}`);
  }
  assert.equal(fs.existsSync(OLD_LOCAL), false, 'old browser/Node/CMD bundle boundlss-local removed');

  const rootReadme = path.join(ROOT, 'README.md');
  assert.ok(fs.existsSync(rootReadme), 'root README exists');
  const readme = read(rootReadme);
  assert.match(readme, /boundlss/);
  assert.match(readme, /桌面/);
  assert.match(readme, /WebView2|WebView/);
  assert.match(readme, /boundlss\.exe/);
  assert.ok(!/start-boundlss\.cmd/.test(readme), 'README no longer instructs the old CMD launcher');
});