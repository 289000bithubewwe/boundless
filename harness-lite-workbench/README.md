# boundlss 工作台工程

本目录是 **boundlss** 的豆包工作台 Takeover 首页工程，与桌面版共享源码（位于 `../build-src/src/`）。

- 名称：`boundlss`（全小写）
- 版本：`1.0.0`
- 图标：`com.doubao/assets/icon.png`（512×512 RGBA PNG）
- 首页：`com.doubao/workbench/manifest.json` → `reconfig.home.mode = "takeover"`，入口 `web/home.html`
- 打包产物：`com.doubao/workbench/web/home.html`、`home.js`、`app.css`
- 设计契约：`DESIGN.md`

## 功能

不内置模型，由用户填写自己的 API Key；支持工作区与会话、GitHub 检索、子智能体协作、技能、快捷任务、上下文自动压缩、JSON 备份导入导出。宿主沙箱内状态仅保存在当前页面内存，不写入 localStorage；外部链接与文件下载通过宿主 `openLink` / `downloadFile` RPC 完成。

## 构建

在 `../build-src` 执行：

```sh
node build.mjs
```

该命令同时输出本地版与工作台版产物。图标可用 `powershell -NoProfile -ExecutionPolicy Bypass -File make-icon.ps1` 从 `desktop/icon-source.png` 裁切并重新生成。

## 本地验证

按用户要求，本项目不使用浏览器自动化进行验证；工程内通过 `../build-src/test/ui-workbench.test.mjs` 的 jsdom 模拟宿主握手与 RPC 冒烟测试，以及 `static.test.mjs` 的清单/CSP/禁用 API 静态校验。

```sh
cd ../build-src
node --test test/ui-workbench.test.mjs test/static.test.mjs
```

## 说明

当前仅保留本地工程源码与构建产物，未上传到豆包账号，也未安装到客户端。

更多使用说明见根目录 [README](../README.md) 与 [docs/](../docs/)。