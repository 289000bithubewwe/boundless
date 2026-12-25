# boundlss · 项目 UI 设计契约

先阅读 `.agents/skills/doubao-plugin-creator/references/guides/ui-design.md`，本文件记录 boundlss 的具体落地方案。

## 定位

- **产品名**：boundlss（品牌、展示名、界面 wordmark 全部固定为小写 `boundlss`）。
- **交付形态（双端同源）**：
  1. **本地完整版**：`boundlss-local/`，完全本地运行 —— Node 本地静态服务 + 浏览器打开 `http://127.0.0.1:3789`，数据持久化在本机浏览器 localStorage，可选本机记住 API Key；可经本机 `/api/proxy` 直连任意 HTTPS 的 OpenAI 兼容服务。
  2. **豆包工作台版**：Workbench Takeover 自定义首页（`mode: "takeover"`，入口 `web/home.html`），单页应用，随包 JS 由 esbuild 打成单一 `web/home.js`；状态保存在当前页面内存，支持 JSON 备份导入导出。
- **核心能力**：多工作区会话、用户自带 API Key 直连 OpenAI 兼容模型、流式回答、GitHub 仓库 / Issue 检索、子智能体并行协作、技能（/ 指令）、快捷任务、上下文自动压缩、任务面板（参考 WorkBuddy 的右侧结果区）、JSON 备份导入导出。
- **不内置模型**：不调用任何平台内置模型；Key 不写入导出备份，只发送给用户选择的模型服务商（工作台版由 CSP 白名单强制约束，本地版经本机服务直连）。
- **测试约束**：不使用浏览器自动化进行验收；核心逻辑用 Node 单元测试与 jsdom 交互测试验证，本地服务用 HTTP 请求验证。

## 版心与布局

- **整体骨架**：三栏应用壳 —— 左侧栏 252px（可折叠抽屉）、中间主区自适应、右侧任务面板 304px（仅会话页，可折叠）。总宽度 ≥ 1040px 时三栏并排；680–1039px 时左侧栏为抽屉；< 680px 时右侧面板亦为覆盖层。
- **宿主底部输入框预留**：`--host-reserve: 160px`（仅工作台版通过 body class `mode-workbench` 启用）。首页主体与聊天输入区都在底部预留该安全区，避免被豆包宿主浮动输入框遮挡；本地版 `--host-reserve: 0px`。
- **首页（新会话）**：主区居中。品牌标 + 标题「探索未至之境」+ `BOUNDLSS · BYOK` 徽标；模式切换「日常办公 / 代码开发」；大输入卡（参考 DSH）；下方 4 个提示词胶囊；连接状态提示。
- **会话页**：顶部 52px 面包屑栏（工作区 / 会话标题、模式、上下文用量、任务面板开关）；中间消息流（最大阅读宽度 820px）；底部输入卡固定在安全区上方；右侧任务面板（概览 / 产物 / 上下文）。
- **页面宽高**：根容器 `100vh` 且 `overflow: hidden`，各栏内部独立滚动；根体积目标 < 1.2 MB。

## 色彩（白色 UI）

- **背景**：主区 `#FCFCFD`，内容卡片/侧栏 `#FFFFFF`，弱底 `#F6F7F9`，选中项 `#EEF3FF`。
- **文字**：主 `#101828`，次 `#667085`，辅助 `#98A2B3`，禁用 `#C5CAD3`。
- **描边**：分割线 `rgba(16,24,40,0.08)`，卡片 `rgba(16,24,40,0.10)`，强描边 `rgba(16,24,40,0.16)`。
- **强调色**：`#2563EB`（主按钮、发送按钮、选中态），浅强调 `#EAF1FF`；成功 `#12B76A`，警告 `#F79009`，危险 `#F04438`。
- **代码块**：GitHub 浅色风格，背景 `#F6F8FA`，描边 `#E4E7EC`，等宽字体 `Consolas / SFMono-Regular / Menlo`。

## 字体、圆角、间距

- 字体：`-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`。
- 字号：标题 28–34px / 600；页面标题 18px / 600；正文 14px / 400，行高 22px；标注 12px；微标 11px。
- 圆角：卡片 14px；输入卡 20px；按钮/输入框 10px；图标按钮 8px；胶囊 9999px。
- 侧栏左右内边距 12px；主区左右 24–40px；区块间距 ≥ 24px（4px 步进）。

## 组件与交互约定

- **图标**：全部内联单色描边 SVG（1.7px stroke，圆角端点），不依赖外部图标库；品牌标为自绘黑色方圆角方块 + 白色抽象“b/折线”符号。
- **按钮**：主按钮蓝底白字；次按钮白底描边；幽灵按钮透明悬停浅灰；危险按钮红字/红底确认。
- **弹窗**：全部自绘 Modal（不使用 `alert/confirm/prompt`），内容区可滚动，底部操作区常驻；设置弹窗左侧分栏 + 右侧滚动。
- **滚动条**：细滚动条（6px，`rgba(16,24,40,.16)`），不抢占视觉。
- **空状态**：图标 + 一句说明 + 1 个主操作。
- **外链**：工作台版仅通过 `app.openLink` 打开 HTTPS 地址，失败时弹出可复制链接的兜底弹窗；本地版使用 `window.open`。
- **导出**：工作台版优先 `app.downloadFile`，失败则展示可复制文本弹窗；本地版使用 Blob 下载。

## 协议与安全约束

- 工作台版首屏 `app.connect()` 完成宿主握手，日志 `boundlss 工作台宿主握手完成`。
- 工作台版 CSP `connectDomains` 仅放行模型服务商与 `api.github.com`；工作台构建不包含 `localStorage/sessionStorage/cookie/IndexedDB`、`eval/new Function`、`window.open`、`<form>` 提交或 `a[download]`。
- 本地版自动保存会话、工作区、技能、快捷任务与设置到 localStorage；API Key / GitHub Token 仅在用户开启「在本机记住密钥」时保存，默认开启并明确提示明文存储位置，可一键清除。导出备份始终不含密钥。
- 业务状态在工作台版保存在页面内存；刷新即清空，可通过「设置 → 数据」导出 JSON 备份并在下次导入恢复。