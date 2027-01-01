# Third-Party Notices

boundlss 自身代码以 MIT License 开源（见 `LICENSE`）。下列第三方组件随发行物分发或用于构建/测试，其许可归各自权利人所有。

## 随桌面版 / 自解压包分发的组件

### Microsoft Edge WebView2 Loader

- 文件：`WebView2Loader.dll`（x64）
- 来源：NuGet 包 `Microsoft.Web.WebView2` 版本 `1.0.4402.50`
- 版权：Copyright (C) Microsoft Corporation. All rights reserved.
- 许可：BSD 3-Clause 风格许可（完整文本见 `build-src/desktop/vendor/webview2/LICENSE.txt` 与 `NOTICE.txt`）
- 说明：boundlss 只分发运行所需的 x64 `WebView2Loader.dll`、许可证与 nuspec 元数据；不包含完整 SDK 的头文件、托管程序集、其它架构运行时或 `wv2winrt` 工具。系统 WebView2 Runtime（`msedgewebview2.exe` 等）由 Microsoft Edge 安装并受其自身许可约束，不随本项目分发。

## 仅用于构建与测试的 npm 依赖（不随 `.exe` 分发）

项目根 `package.json` 与 `build-src/package.json` 中的 `devDependencies` 仅用于构建前端与运行测试，不会被打包进 `boundlss.exe` 或 `boundlss-self-extract.exe`：`esbuild`、`jsdom`、`@resvg/resvg-js`、`@modelcontextprotocol/sdk`、`@modelcontextprotocol/ext-apps` 等。安装时请遵循各自 `node_modules/<package>/LICENSE` 中的条款；`package-lock.json` 固定了对应版本。

## 开发工具

- Rust 工具链（rustc / cargo，MIT / Apache-2.0）
- Node.js（MIT）
- Microsoft Visual C++ Build Tools 与 Windows SDK（Microsoft 许可）
- Microsoft Edge / WebView2 Runtime（Microsoft 许可）

## 内置离线知识包（v1.3.0 起）

boundlss 内置离线知识包（`build-src/resources/packs.pack`）：Apple Design Skill 与 Apple Human Interface Guidelines 原文（MIT 技能结构 + Apple HIG 原文版权归 Apple Inc.）、GoogleChrome `modern-web-guidance` v1.0.5（Apache-2.0 / CC-BY-4.0）、`google-gemini/demolab`（Apache-2.0，4 技能）、`affaan-m/ECC`（MIT，8 技能，已追加 boundlss 本地适配说明并映射 `skill-comply` 工具名）。完整固定提交、收录范围、许可与修改说明见 `docs/THIRD_PARTY_NOTICES.md`。

## 设计参考与致谢

boundlss 的界面与交互参考了 DeepSeek Harness 的轻量白色首页与工作区体验，以及 WorkBuddy 的右侧任务面板思路；桌面封装参考“桌面壳 + 内嵌界面 + 本地运行时”架构，并独立重写为 Rust x64 原生 Win32 + 系统 WebView2 + 进程内本地服务。DeepSeek Harness / Cordis 是其各自权利人的项目；本项目不包含其源代码，仅提供独立编写的插件兼容垫片与运行时。

如果发现署名或许可信息有遗漏，请提交 Issue，我们会尽快修正。