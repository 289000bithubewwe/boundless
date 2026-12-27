# Contributing to boundlss

感谢你愿意改进 boundlss！这是一个本地优先的 Windows x64 桌面工具，欢迎提交 Issue 与 Pull Request。

## 开发环境

- Windows 10 / 11 x64，已安装 Microsoft Edge WebView2 Runtime
- Rust（MSVC x64 目标，`x86_64-pc-windows-msvc`）与 Visual Studio 2022 C++ 生成工具、Windows SDK
- Node.js 20+

详细步骤见 [docs/BUILD_AND_TEST.md](docs/BUILD_AND_TEST.md)。

```powershell
cd build-src
npm ci
npm run build:desktop
npm test
```

## 提交前检查

1. 运行 `npm test`（62 项测试，低 CPU 环境可让命令保持在 `BelowNormal` 优先级执行），确保全部通过。
2. 不要提交 `node_modules/`、`build-src/rust/target/`、生成的 `app.res`、`sfx_payload.bin` 或个人路径、API Key、Token。
3. 修改 Rust 代码时保持 **零第三方 crate** 与 `unsafe` FFI 的显式注释；新增 Win32/COM 调用请确认 x64 结构体对齐与句柄释放。
4. 修改插件平台时同步更新 `build-src/rust/src/plugins.rs` 的清单 v2 预检、`build-src/src/plugins.js` 的能力/贡献点门控与 UI 插槽运行时、`build-src/plugin-runtime/` 下的垫片、`docs/PLUGIN_GUIDE.md` 与 `build-src/test/plugins.test.mjs`；界面颜色使用 `--accent*` / 中性变量，确保背景调色器联动。
5. 涉及界面的改动请附上脱敏截图（不要包含个人用户名路径或密钥）。
6. 请保持“白色 UI + 可调色器联动的主色变量 + 简洁布局”的设计基调；新主题请通过外观设置扩展，不覆盖用户已保存的偏好。

## 提交 Issue

- 说明操作系统版本、boundlss 版本（设置页或 `--smoke-test` 报告）、复现步骤与期望结果。
- 涉及 WebView2 的问题请附上 `%TEMP%\boundlss-rust-debug.log`（设置 `BOUNDLSS_RUST_DEBUG=1` 后复现），并确认已去除个人信息。
- 插件问题请说明插件名称、依赖的模块与插件页显示的错误原因。

## 代码风格

- Rust：`rustfmt` 默认风格；模块职责见 `build-src/rust/src/` 文件头注释。
- JavaScript：ES modules、两空格缩进、单引号（现有文件风格）。
- PowerShell：`$ErrorActionPreference = 'Stop'`；构建脚本不要写死个人目录，使用 `build-env.ps1` 的探测函数。
- 文档：中文为主，命令与标识符保持英文原样。

提交 Pull Request 即表示你同意以 MIT License 授权你的贡献。