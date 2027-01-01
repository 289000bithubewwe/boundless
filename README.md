# 无界 boundlss · 本地桌面智能工作台

**无界 boundlss** 是一个轻量、白色 UI、完全本地部署的个人 AI 工作台：不内置模型，填写自己的 API Key 接入任意 OpenAI 兼容模型；支持上下文自动压缩、GitHub 查询、子智能体、技能、快捷任务、工作区资料、五档本地文件/命令权限、**真 `SKILL.md` 技能通道与离线知识包（Apple HIG 124 篇原文 / modern-web-guidance 217 篇 / demolab 4 技能 / ECC 精选 8 技能，含 boundlss 适配）**、**技能中枢（14 个内置技能与已安装技能整合为单个 AI 自动路由、按需加载、省 Token 插件）**、**证据式写入门禁**、**Rust 原生核心框架 3.1（无头浏览器 / 桌面电脑操作 / 代码诊断修复基线 / 多语言运行时与排障）**、**长期记忆冻结快照 / 本地会话检索 / Plan Canvas 计划画布 / 分层 cron 触发器 / 技能库体检归档 / 防篡改评测审计（v1.4.0）**、**DSH 0.4 旧插件兼容桥与可选本地能力包（MinerU 文档转换、whisper.cpp 本地语音、确定性求解器、中文文风体检、每日简报，v1.5.0）**、**Rust 核心插件转换服务**、背景色盘调色器、**插件平台 2.0（清单 v2 / UI 插槽 / 生命周期）**、**MCP 双向桥（设置 → MCP 服务，stdio 客户端 + 本地 JSON-RPC 服务端）**、**豆包 / DeepSeek Harness 同款归档对话（设置 → 归档对话，只读查看、搜索、恢复、删除）**、**工作区文件变更检查点与一键回滚**、**OpenAPI 3.1 与健康巡检**、DSH / Cordis 插件兼容、系统托盘后台运行与 JSON 备份导入导出。

**v1.5.0（含 v1.4.0）的主题是“可沉淀的本地知识层 + 可选能力包”**：v1.4.0 新增长期记忆冻结快照（会话开始冻结、会话中修改只落盘并在下条消息附变更注记）、零 LLM 本地会话检索、Plan Canvas 计划画布（批注回推、版本冲突检测、verdict 审批与归档）、分层 cron（执行前零 Token 预检、缺配置 `blocked_config` 只提醒一次、不自动执行 shell）、技能库体检与可恢复归档 ledger、内容寻址的评测记录/对比/激活失败自动回滚；v1.5.0 新增 DSH 0.4 旧插件兼容桥（`/api/plugins/dsh/rpc` 的 `listBundles / listVersionExemptions / setVersionExemption / listVersions / updateBundle`，版本豁免与兼容更新），以及默认离线、不自动下载模型、可卸载的可选本地能力包：`document_convert`（MinerU 4.x，缺失返回 `NEED_SETUP`）、`transcribe_audio`（whisper.cpp 本地转写）、`solver`（匈牙利指派 / 确定性调度）、`writing_voice_stats`（中文文风统计）与 `daily_brief` + `http_fetch`（受控抓取、跨日 URL 去重、配额截断的每日简报）。原生工具由 19 个增至 22 个，全部经 ToolHost 权限链与审计执行。

**v1.3.0 的主题是“可验证的技能与设计质量”**：新增真实 `SKILL.md` 技能通道（索引、按需读取、全文检索、体检、预检与安全安装、`/命令` 展开、旧参考资料自动折叠省 Token）、**技能中枢单插件**（模型只看到一个 `skill` 工具，按任务自动选出最匹配技能并仅加载该 `SKILL.md`，不再常驻 9 份工具定义与技能目录，未命中直接通用作答）、证据式写入门禁（没有真实读取/诊断证据时拒绝凭空改写，3 次后带警告放行防卡死）；HIG 检索、现代 Web 指南检索、对比度检查、设计 token 检查、无障碍检查等 9 项能力全部收进 `skill` 的 `action` 分发（旧工具名仅保留为兼容别名，不进入模型目录）；内置完整离线知识包，全部随 `boundlss.exe` 分发，不联网、不执行上游脚本。v1.2.1 的框架能力、v1.2.0 的插件平台 2.0、检查点回滚、OpenAPI 3.1 与 v1.1 的工具内核全部保留。

**v1.2.1 的主题是“底层框架化 + 多语言通吃”**：`browser` / `computer` / `diagnose` / `polyglot` 四项能力与插件转换核心服务直接编译进 `boundlss.exe`，不再占插件位；`polyglot` 让平台能探测、分析、运行并排查 Python / Java / Kotlin / C#/.NET / C/C++ / JavaScript / TypeScript / Go / Ruby / PHP / Rust 项目；MCP 与归档对话统一归位到「设置」。

### v1.5.0 更新要点（含 v1.4.0）

- **DSH 0.4 旧插件兼容桥（v1.5.0）**：`POST /api/plugins/dsh/rpc` 支持 `pluginManager.listBundles / listVersionExemptions / setVersionExemption / listVersions / updateBundle`（另有 `/api/plugins/dsh/list` 兼容别名）；返回 `{ ok, value }` 或 `{ ok:false, error:{ code, message } }`，未知方法 `METHOD_NOT_FOUND`；版本豁免（仅绑定单个精确非预发布版本，`setVersionExemption` / `updateBundle` 需 `fullAccess` 或 `autoReview` 且显式 `confirm:true`，更新暂存校验失败自动回滚）；`listBundles` 返回 `runtimeVersion: "0.4.0"`（DSH 兼容宿主）与 `bundles`。
- **长期记忆与本地知识层（v1.4.0；运行时入口）**：设置页原「记忆与计划」大面板与右侧计划检查器已移除，能力改为与 AI 运行时绑定：每回合自动注入冻结的长期记忆快照（会话内修改只附 `changedText` 变更注记）；对话输入框左下角「+」菜单提供豆包同款 **计划 / 目标** 两个入口——选「计划」发送后先输出可执行计划，运行时自动保存为 Plan Canvas 并绑定当前会话（回复内嵌「计划已绑定当前会话」卡片，输入框上方显示计划 chip，可一键解绑），选「目标」发送则写入当前会话目标并持续注入系统提示词（同样有目标 chip 可解绑）。底层 `knowledge.js` + `knowledge.rs` 仍提供长期记忆（`memory / rules / user` 三层，`WORKSPACE_WRITE` 默认 `unreviewed`，用户级需显式确认）、`/api/memory/snapshot` 会话冻结快照与变更注记、`/api/memory/sessions/sync` + `/api/memory/session_search` 零 LLM 本地会话检索、技能库健康检查/归档/恢复与 ledger、Plan Canvas 计划画布（`/api/plans/*` 含批注、待处理回推、verdict、版本冲突、归档）、分层 cron（`/api/cron/*` 预检、首次 `blocked_config` 提醒、run-now、claim/result）、评测与防篡改审计（`/api/eval/*` 的 SHA-256 指纹、append-only 记录、配对比较、激活回滚）。
- **可选本地能力包（v1.5.0，默认离线、不自动下载模型、可卸载）**：`GET/POST /api/capabilities/status` 暴露 `document / speech / solver / writing_voice / daily_brief` 模块状态；新增原生工具 `http_fetch`（只允许公开 http/https，本机 curl 受控只读拉取，限制大小/重定向/超时，不携带密钥与自定义头）、`transcribe_audio`（仅本地 whisper.cpp，缺二进制或 `ggml-*.bin` 模型返回 `NEED_SETUP`，输出写入 `<数据根>/transcripts`）、`daily_brief`（批量打分 JSON、同批与跨日 URL 去重、按分数排序并按配额截断，写入 `<数据根>/daily-brief/YYYY-MM-DD.md`）；`document_convert`（仅 MinerU 4.x，禁用遥测与自动下载）、`solver`（匈牙利最优指派 / 确定性调度）、`writing_voice_stats`（中文文风统计）全部离线可用。每日简报通过 cron 提示词流程组合 `http_fetch → 打分 → daily_brief`，不是云端抓取服务。
- **离线知识包与许可**：完整内置 Apple HIG 原文、modern-web-guidance、demolab、ECC 8 技能（末尾追加 boundlss 适配说明，`skill-comply` 工具名改为 boundlss 原生工具）；来源、固定提交、许可证与修改说明见 [docs/THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md)。
- **测试与发布物**：新增 `test/v15.test.mjs`（DSH RPC、记忆冻结/会话检索/技能归档恢复、cron 零模型调用预检、评测比较与回滚、`http_fetch` 本机 HTTP、`daily_brief` 去重配额、`transcribe_audio` fake whisper 成功路径、能力状态与对话框 `+` 计划/目标运行时绑定）；全套 10 个测试文件 **106 / 106 通过**，Rust 库单测 **12 / 12 通过**。版本元数据同步为 `1.5.0`（Cargo、health、前端状态与插件运行时）。

### 🌌 boundless 生态仓库（联动入口）

| 仓库 | 内容 |
| --- | --- |
| **boundless**（本仓库） | 最新版 v1.5.0 主仓库：Rust 原生桌面工作台 + 完整源码 + Releases 安装包 |
| [boundless-legacy](https://github.com/289000bithubewwe/boundless-legacy) | 🏛 老版本档案馆：v1.0 → v1.5 版本时间线、工程档案、源码入口与迁移指南 |
| [boundless-learn](https://github.com/289000bithubewwe/boundless-learn) | 🎓 学习教学与源码注解：9 条源码阅读主线、7 个版本课程、12 个动手练习与自检清单 |
| [boundless-modules](https://github.com/289000bithubewwe/boundless-modules) | 🧩 模块拆分：31 个 Rust 模块、27 个前端模块、API 面与 Plugin SDK 全图 |
| [boundless-skills](https://github.com/289000bithubewwe/boundless-skills) | 🎯 技能中枢：单插件自动路由、离线知识包清单与 SKILL.md 创作指南 |
| [个人主页](https://github.com/289000bithubewwe) | ✨ 作者 GitHub 主页与项目全景 |

### v1.3.0 更新要点

- **真 `SKILL.md` 技能通道**：`/api/skills/list|catalog|doctor|read|search|route|preflight|install` 与统一的 `skill` 工具；支持 `/apple-design` 等命令展开，大段参考资料在同一会话出现 ≥2 条后续助手消息后折叠为短占位，需要时可重新读取。
- **技能中枢（单个插件，自动路由省 Token）**：插件页新增「技能中枢」原生卡片与 `enableSkills` 开关（默认开启）。AI 工具表只暴露一个 `skill` 工具（`action` 支持 `auto / list / read / search / doctor / hig / web / contrast / tokens / a11y`）：`auto` 用确定性关键词 + 元数据匹配从 14 个内置技能和已安装技能中选出最匹配项，只加载该 `SKILL.md`（默认 8000 字符，可调），未命中不加载任何正文；系统提示词不再每轮注入最多 24 条技能目录。关闭开关后 `skill` 工具、提示词说明与 `/技能命令` 展开全部隐藏，旧工具名 `skill_list / skill_read / skill_search / skill_doctor / ui_* / web_guidance_search` 仍可作为后端兼容别名直接调用，但不在目录与模型工具表中出现（原生工具描述符由 20 个精简为 12 个）。
- **信任边界与预检**：安装前检查文件数/体积/`SKILL.md` 大小、frontmatter、必填章节、缺失引用、重名与脚本提示；缺失引用为阻断错误；安装只复制文件并原子替换，**绝不执行技能脚本**（`trusted:false`、`executesScripts:false`）。
- **统一错误封套与 doctor**：`BAD_INPUT / INVALID_ARGS / NEED_SETUP / NOT_FOUND / RATE_LIMITED / UPSTREAM_BROKEN / TIMEOUT / FORBIDDEN / CANCELLED` 等错误统一带 `code / error / hint / retryable / nextAction`，供模型和前端使用；`skill_doctor` 检查知识包完整性、技能目录、可选密钥配置并给出下一步。
- **证据式写入门禁**：`fs_write / fs_edit / fs_delete` 执行前必须存在当前用户回合内真实成功的读取、目录列举、搜索、设计检查或诊断证据；口头“已检查”无效，同目标连续拦截 3 次后带警告放行；可用设置页开关或 `[skip-evidence-gate]` 显式豁免。
- **离线设计知识包与确定性 UI 工具**：内置 Apple Design Skill（含 124 篇 HIG 原文，MIT + Apple 版权）、modern-web-guidance 217 篇（Apache-2.0 / CC-BY-4.0）、demolab 4 技能（Apache-2.0）、ECC 精选 8 技能（MIT）；新增 `ui_hig_search / web_guidance_search / ui_contrast_check / ui_color_tokens_lint / ui_a11y_lint`，设计审查引用真实规范而不是凭记忆。
- **技能管理收进技能中枢弹窗**：原独立「技能」页与侧栏入口已删除，插件页「技能中枢」卡片默认只显示摘要（与内置插件卡一致），点击图标或标题打开「技能中枢 · 技能管理」弹窗：内置技能与离线知识包（Apple HIG 原文 / modern-web-guidance / demolab / ECC 精选）、已安装技能、自定义技能分组展示来源路径、离线标识与 `prerequisite` 配置提示，并支持启停、新建/编辑/删除与「在对话中使用」；旧 `skills` 视图自动重定向到插件页。
- **常驻热核与启动性能（`perf.rs`）**：新增 64 字节缓存行 `MailboxSlot` + 64 槽 SPSC 环形队列、预注册 opcode 热核调度表、`Local\boundlss.mailbox.v1` 共享内存唤醒通道（`WaitOnAddress` / `WakeByAddressSingle`）与 TSC/QPC 微基准；`boundlss.exe --background` 以隐藏窗口预热 WebView2 常驻托盘，再次启动直接写 64B 信箱唤醒已有窗口；新增 `GET /api/perf/report`、`POST /api/perf/bench`，`/api/health` 增加 `perf` 摘要与能力标记；设置 → 关于新增「热核与启动性能」面板展示启动时间线、热核/信箱延迟与唤醒状态，启动阶段时间线写入 `%LOCALAPPDATA%\boundlss\logs\startup-trace.json`。
- **许可声明**：第三方来源、固定提交、许可证与修改说明见 [docs/THIRD_PARTY_NOTICES.md](docs/THIRD_PARTY_NOTICES.md)。

从 **v1.1** 起，boundlss 具备 Rust 原生「平台工具内核」：所有工具统一注册进 **ToolHost**，按固定链路执行并写入 JSONL 审计；**JobCenter** 管理任务全生命周期，**EventBus** 通过 `/api/events` SSE 推送进度；前端「运行中心」支持任务、日志、审批、取消、产物与审计导出；**browser / computer / diagnose / polyglot** 四项框架能力与**插件转换内核**直接编译进 `boundlss.exe`（无 Node/Playwright 运行时），并通过 `GET /api/framework` 暴露能力元数据、动作列表与内置方法论提示词。

**v1.2「插件平台 2.0」** 把插件系统从“能用”升级为“可扩展的平台接口”：清单 v2 强制声明 `capabilities` 与 `contributes`，未声明即不可调用对应能力；新增右侧面板 Tab、设置页卡片、输入区动作、工具结果自定义渲染四类 UI 插槽（支持只读视图与交互视图）；补齐安装、升级、历史版本回滚、禁用彻底清理与升级失败自动回滚；提供插件模板与 3 个官方示例，预检明确写出“缺什么 / 为什么不能装 / 建议”。v1.2.1 在此基础上完成底层框架化与设置中心归位，**v1.2.0 / v1.1.0 / v1.0.0 全部作为学习版保留**，配套 [docs/LEARNING_PATH.md](docs/LEARNING_PATH.md)。

> ### 🚀 v1.2.1 历史发布回顾：Rust 核心框架 3.1 · 把 AI 工作台的“发动机”焊进内核！
>
> **这不是一次小修小补，而是 boundlss 从「好用的本地 AI 工作台」进化为「Rust 原生全栈 AI 工作台底座」的里程碑。** 浏览器操作、电脑操作、代码诊断修复、多语言运行时，以及原本占着插件位的插件转换器——全部下沉为直接编译进 `boundlss.exe` 的底层架构（`boundlss-core-rust 3.1`）；不是可选插件，不是零散提示词，是平台发动机本身。
>
> - **⚡ 四大底层能力 + 一项核心服务，直接长进 exe**：`browser` 原生无头浏览器（复用系统 Edge/Chrome，紧凑页面快照 + 元素引用 + 截图产物）、`computer` 原生电脑操作（Win32 窗口枚举 / 控件树 / PNG 截图 / 键鼠输入）、`diagnose` 诊断修复基线（git 状态 + 复现命令 + 稳定指纹 + JSON 证据 + `verify` 复验）、`polyglot` 多语言运行时与排障；`converter.rs` 成为始终启用的核心服务（`plugin-converter`），安装/扫描插件时内部自动调用，插件页不再有转换器卡片。
> - **🌍 不止 Rust！原生多语言运行时让平台通吃老牌语言项目**：`polyglot` 一次探测本机 **26 项工具链**，扫描并识别 **Python / Java / Kotlin / C#/.NET / C / C++ / JavaScript / TypeScript / Go / Ruby / PHP / Rust** 等 **10 种语言**项目的框架、入口与依赖清单，自动生成 `install / build / run / test / lint` 推荐命令，按 `task` 受控执行；报错时跨语言分类（模块缺失、JDK 版本、链接错误、.NET SDK、Go 模块、测试失败、超时等）并给出证据与修复建议。Rust 是 boundlss 的骨骼，老牌语言是它真正能干活的对象。
> - **🎛️ 设置中心归位：MCP 服务 + 归档对话**：MCP 双向桥从插件页迁入 **设置 → MCP 服务**（连接配置归设置，不再混进插件工坊）；新增豆包 / DeepSeek Harness 同款**归档对话**，并按信息架构放入 **设置 → 归档对话** 独立标签页——侧栏会话悬停归档、只读查看完整历史、搜索、恢复、二次确认删除，侧栏底部不再塞归档入口。
> - **✨ 体验精修：多会话后台并发 + 工作区图片资料 + 主题化回到底部**：生成中不再锁住界面，可随时打开设置、返回首页、新建或切换会话，并让多个会话在后台同时生成，侧栏实时标记运行中的会话；工作区「添加资料」现在支持 PNG / JPG / JPEG / WebP / GIF / BMP / AVIF 图片，自动压缩、生成缩略图与预览，并随最近一条用户消息以多模态输入发送，模型不支持图片时自动剥离图片并回退为纯文本继续；「回到底部」改为居中悬浮、跟随主题底色/描边/阴影与入场动画的胶囊按钮，不再像独立的白色贴块。
> - **🧱 v1.2.0 / v1.1.0 的硬实力全部继承**：插件平台 2.0（清单 v2 能力/贡献点门控、四类 UI 插槽、安装/升级/回滚/禁用清理）、MCP 双向桥（stdio 客户端 + 本地 JSON-RPC 2.0 服务端）、工作区检查点与一键回滚、OpenAPI 3.1 + 健康巡检、ToolHost 六段执行链路、五档权限 + 自动审查 + JSONL 审计、JobCenter + SSE + 运行中心、8 个 DSH / Cordis 兼容垫片、系统托盘后台运行。**自动化测试全量通过。**
> - **🎓 老版本全部保留为学习版，而且学得更明白**：v1.2.0、v1.1.0、v1.0.0 均作为**学习版**长期保留在 GitHub Releases，并统一补上更完整的「学习版说明」。新增 **[docs/LEARNING_PATH.md](docs/LEARNING_PATH.md) 学习与开发路线**：逐版本拆解 v1.0.0 桌面壳 → v1.1.0 工具内核 → v1.2.0 插件平台/检查点/MCP → v1.2.1 底层框架化与多语言运行时，附源码阅读顺序、关键模块地图、开发思路、动手练习、自检清单和从 0 复刻的 12 步路线。
>
> 👉 [v1.2.1 历史更新说明](https://github.com/289000bithubewwe/boundless/releases/tag/v1.2.1) · 🎓 [v1.2.0 学习版](https://github.com/289000bithubewwe/boundless/releases/tag/v1.2.0) · 🎓 [v1.1.0 学习版](https://github.com/289000bithubewwe/boundless/releases/tag/v1.1.0) · 🎓 [v1.0.0 最老学习版](https://github.com/289000bithubewwe/boundless/releases/tag/v1.0.0) · 📚 [学习与开发路线](docs/LEARNING_PATH.md) · 🧾 [第三方许可声明](docs/THIRD_PARTY_NOTICES.md) · [learning-edition 分支](https://github.com/289000bithubewwe/boundless/tree/learning-edition)

桌面壳、本地 HTTP 服务、工具内核、HTTPS 流式代理、WebView2 宿主与单文件自解压安装器全部使用 **Rust x64 原生程序**实现，不依赖 .NET / Electron / 运行时 Node.js。

[![Release](https://img.shields.io/github/v/release/289000bithubewwe/boundless?color=FB923C&label=release)](https://github.com/289000bithubewwe/boundless/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-FB923C.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-2B2118.svg)](#下载与安装)
[![Rust](https://img.shields.io/badge/Rust-x64%20native-FB923C.svg)](docs/ARCHITECTURE.md)
[![Tests](https://img.shields.io/badge/tests-106%20passing-2F855A.svg)](docs/BUILD_AND_TEST.md)

<p align="center">
  <img src="https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/logo.png" width="120" alt="boundlss 图标">
</p>

<p align="center">
  <img src="https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-home.png" alt="boundlss 主界面截图" width="1020">
</p>

<p align="center"><sub>主界面：白色 UI、蜜桃基础默认主题（#FB923C · 氛围 50% · 对话框底色 100% · 用户气泡 100%）、侧栏停靠条与两行紧凑输入区。</sub></p>

<p align="center">
  <img src="https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-run-center.png" alt="boundlss 运行中心截图" width="1020">
</p>

<p align="center"><sub>运行中心：任务统计、状态筛选、审核/审批标记、标准结果封套、执行日志与产物按钮；支持审批、取消与审计导出。</sub></p>

---

## 目录

- [下载与安装](#下载与安装)
- [界面预览](#界面预览)
- [核心功能](#核心功能)
- [v1.5.0 更新要点（含 v1.4.0）](#v150-更新要点含-v140)
- [v1.3.0 更新要点](#v130-更新要点)
- [v1.1 平台工具内核与运行中心](#v11-平台工具内核与运行中心)
- [v1.2.1 新能力：Rust 核心框架 3.1、多语言运行时与设置中心](#v121-新能力rust-核心框架-31多语言运行时与设置中心)
- [v1.2.0 基础能力：MCP 双向桥、工作区检查点与 OpenAPI](#v120-基础能力mcp-双向桥工作区检查点与-openapi)
- [系统托盘与后台运行](#系统托盘与后台运行)
- [插件平台 2.0（清单 v2 / UI 插槽 / 生命周期）](#插件平台-20清单-v2--ui-插槽--生命周期)
- [学习与开发路线（学习版怎么读）](#学习与开发路线学习版怎么读)
- [架构总览](#架构总览)
- [1:1 对照与 Rust 重写修复的 Bug](#11-对照与-rust-重写修复的-bug)
- [目录结构](#目录结构)
- [数据、隐私与安全边界](#数据隐私与安全边界)
- [本地服务接口（进程内）](#本地服务接口进程内)
- [构建与自动化自检](#构建与自动化自检)
- [常见问题](#常见问题)
- [参与贡献与开源许可](#参与贡献与开源许可)

## 下载与安装

> **版本选择**：当前最新版本为 **v1.5.0 无界**（长期记忆冻结快照 / 本地会话检索 / Plan Canvas / cron / 技能体检归档 / 评测审计 + DSH 0.4 旧插件兼容桥 + 可选本地能力包 + 真 `SKILL.md` 技能通道 + 单个 `skill` 技能中枢插件 + 插件平台 2.0 + Rust 核心框架 3.1）；GitHub 上保留 **v1.3.0**、**v1.2.1**、**v1.2.0**、**v1.1.0** 与 **v1.0.0** 作为**学习版**（[Release v1.2.1](https://github.com/289000bithubewwe/boundless/releases/tag/v1.2.1) · [Release v1.2.0（学习版）](https://github.com/289000bithubewwe/boundless/releases/tag/v1.2.0) · [Release v1.1.0（学习版）](https://github.com/289000bithubewwe/boundless/releases/tag/v1.1.0) · [Release v1.0.0（学习版）](https://github.com/289000bithubewwe/boundless/releases/tag/v1.0.0) · [learning-edition 源码分支](https://github.com/289000bithubewwe/boundless/tree/learning-edition) · [学习与开发路线](docs/LEARNING_PATH.md)）。当前仓库内附带的 `boundlss-self-extract.exe` 与 `boundlss-desktop` 已同步为 v1.5.0 构建，GitHub Release 同步发布。

### 方式一：单文件自解压安装包（推荐）

从 GitHub Releases 直接下载最新版：

**[⬇ 下载 boundlss-self-extract.exe](https://github.com/289000bithubewwe/boundless/releases/latest/download/boundlss-self-extract.exe)**

也可以使用仓库内附带的同版本副本：[`boundlss-self-extract.exe`](boundlss-self-extract.exe)（与 Release 资产字节一致）。

双击打开原生 GDI 绘制的安装界面：

<p align="center">
  <img src="https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-installer.png" alt="boundlss 自解压安装器界面" width="460">
</p>

- 默认安装位置为 `%LOCALAPPDATA%\Programs\boundlss`；点击“选择安装位置”可改目录（选择磁盘根目录时会自动追加 `\boundlss`）。
- 默认勾选“创建桌面快捷方式”和“安装完成后运行 boundlss”，可自行取消。
- 安装过程显示进度与状态文字（解压、创建快捷方式）；完成后出现“完成”按钮。
- 内嵌 BLSF 归档包含 `boundlss.exe`、`WebView2Loader.dll`、`README.md`；解压时校验路径防目录穿越、相同内容跳过、不同内容先写 `.sfx-tmp` 再原子替换。
- 静默参数（测试/部署用）：
  - `boundlss-self-extract.exe --extract-only <目录>`：只解压，不建快捷方式、不启动。
  - `boundlss-self-extract.exe --dir <目录>`：解压到指定目录并启动。

> 系统要求：**Windows 10 / 11 x64**，系统已安装 Microsoft Edge WebView2 Runtime（Windows 11 自带，Windows 10 可从微软官网安装 Evergreen Runtime）。

### 方式二：免安装绿色目录

下载或克隆仓库后直接运行：

```text
boundlss-desktop\boundlss.exe
```

`boundlss-desktop` 仅包含 3 个文件：

| 文件 | 作用 |
| --- | --- |
| `boundlss.exe` | Rust x64 桌面主程序（PE32+ GUI 子系统，无控制台；内嵌 `index.html` / `app.js` / `app.css` / 图标 / DWM 清单） |
| `WebView2Loader.dll` | 系统 WebView2 Runtime 的 x64 原生加载器（按需动态加载） |
| `README.md` | 本手册副本 |

### 方式三：从源码构建

需要 Node.js、Rust（MSVC x64 目标）、Visual Studio 2022 C++ 生成工具与 Windows SDK；详见 [docs/BUILD_AND_TEST.md](docs/BUILD_AND_TEST.md)。

```powershell
cd build-src
npm ci
npm run build:desktop    # 前端构建 → rc 资源 → cargo release → 组装 boundlss-desktop
npm run build:sfx        # 先构建桌面版 → 打包 BLSF → 编译单文件安装器
npm test                 # 106 项自动化测试（10 个测试文件）
```

构建脚本会自动查找 `BOUNDLSS_RUST_TC`、PATH 中的 `cargo.exe` 或默认 rustup 目录，以及 MSVC / Windows SDK，不依赖特定电脑的用户名路径；`npm run` 通过 `build-src/run-ps.mjs` 自动选择 `pwsh` 或 `powershell`（也可用 `BOUNDLSS_PWSH` 指定）。

### 首次配置（BYOK）

1. 打开桌面快捷方式 `boundlss`（或运行 `boundlss.exe`）。
2. 点击右上角“设置”，选择模型服务商（内置 DeepSeek / OpenAI / OpenRouter / 硅基流动 / Moonshot / 智谱 / 百炼 / 火山引擎豆包 / 腾讯混元 / 百度千帆 / MiniMax / 阶跃星辰 / 讯飞星火 / xAI / Gemini / Groq / Mistral / Together / Fireworks / NVIDIA NIM / GitHub Models 共 21 家，并支持任意 HTTPS OpenAI 兼容自定义接口）。
3. 填写自己的 API Key，选择模型/版本，或点击“拉取模型列表”/手动输入模型 ID。
4. 桌面版所有模型请求都经进程内 HTTPS 代理转发，沿用系统（含 VPN）代理设置，无跨域限制。

输入区底部的模型胶囊会读取已接入 API 的 `/models` 列表，只显示该 API 实际可用的对话模型（带更新日期、当前模型对勾，可手动刷新）；未接入的服务商/模型不会出现在选择器中。点击胶囊可切换模型、推理等级（自动 / Low / Medium / 最高，对应 `reasoning_effort`）以及智能体团队协作开关。

## 界面预览

| 主页与默认外观 | 自解压安装器（原生 GDI） |
| --- | --- |
| ![主页](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-home.png) | ![安装器](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-installer.png) |

| 插件插槽页 | 插件配置弹窗（schema 自动生成） |
| --- | --- |
| ![插件插槽](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-plugins.png) | ![插件配置](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-plugin-config.png) |

| 运行中心（v1.1） | 工具调用审计（v1.1） |
| --- | --- |
| ![运行中心](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-run-center.png) | ![审计面板](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-run-center-audit.png) |

图示说明：

- **主页**：左侧工作区/会话侧栏，底部为合并后的连接状态与色盘入口停靠条；主区居中光学校准，两行输入区包含工作区、模式、权限、GitHub、子智能体快捷入口。
- **安装器**：暖白 Canvas、墨色标题、红色主按钮、148×44 胶囊主按钮；品牌副标题“本地智能工作台 · 安装程序”。
- **插件插槽**：随调色器联动的插槽总览横幅 + 插件卡独立状态灯、清单 v2 / DSH 兼容徽章、能力 chip 与槽位计数；官方示例与插件模板入口。
- **插件配置**：表单由插件导出的 `Config.toUI()` 自动生成，保存后立即热重载并持久化。
- **运行中心**：统计卡、状态筛选、任务卡、运行中任务的取消按钮、等待审批任务的批准/拒绝、右侧标准结果封套、执行日志与产物按钮。
- **审计面板**：每次工具调用的时间、工具名与来源、权限模式、判定结果、状态、参数摘要、错误码与耗时；右上角可导出标准 JSONL。

更多架构与流程图：[`https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/architecture.svg`](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/architecture.svg)、[`https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/plugin-flow.svg`](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/plugin-flow.svg)。

## 核心功能

- **BYOK，不内置模型**：内置 21 家服务商，每家提供多个模型/版本卡片（可切换版本、拉取账号可用模型列表、手动输入任意模型 ID），支持任意 HTTPS OpenAI 兼容自定义接口；桌面版所有请求经本机代理转发。
- **独立白色 UI 桌面窗口**：三栏布局（工作区/会话侧栏、主区、右侧任务面板），白色标题栏、无系统蓝色外框、自定义最小化/最大化/关闭按钮、可缩放；无浏览器地址栏、无标签页、无控制台。
- **后台运行与系统托盘**：关闭窗口后隐藏到任务栏通知区域继续运行（类似 DeepSeek Harness），托盘右键菜单“打开 boundlss / 退出 boundlss”，再次启动自动唤醒已有实例。详见[系统托盘与后台运行](#系统托盘与后台运行)。
- **外观与主题**：基础默认外观为 **蜜桃（#FB923C）· 氛围浓度 50% · 对话框底色 100% · 用户气泡底色 100%**；背景调色器支持色盘实时取色、精选氛围切换并持久化背景，可独立微调画布、对话框与用户气泡颜色；「恢复默认」一键回到蜜桃基础默认（「素白」可切回纯白）。保留白色 UI 与黑色权限图标；已有本机外观设置不会被升级覆盖。
- **布局设计**：侧栏底部把连接状态与色盘入口合并为统一暖白停靠条，去掉重复齿轮图标，服务商与模型名完整展示；新会话按钮、导航与工作区列表节奏收紧；首页主区整体光学校准上移，输入区改为两行紧凑布局（22px 圆角、更轻盈状态胶囊），顶栏与侧栏头对齐；安装器增加品牌副标题与更醒目的 148×44 主按钮，纵向留白居中。
- **原生复制粘贴**：输入框右键仅剪切/复制/粘贴，消息气泡右键自动选中并仅显示复制；所有气泡与输入区支持原生文本选择。
- **主流级回复与展示**：内置回答框架参考豆包 / DeepSeek Harness / ChatGPT / Claude / Cursor 等产品，默认结论先行、按任务自适应结构（快问快答、操作排查、对比选择、代码工程、写作、调研、方案计划），不再强制在正文输出“思考链/结论”模板；设置 → 生成与压缩可切换「自动 / 精简 / 标准 / 详细」回复风格。Markdown 支持嵌套列表、任务清单、提示块、对齐表格、安全图片、代码语言与文件名标签、本地语法高亮、流式未闭合代码块容错；思考与工具调用收进可折叠“执行过程”摘要，支持复制反馈、停止后继续生成、友好错误卡、自动升级通知卡；「回到底部」按钮居中悬浮在输入区上方，底色、描边与阴影跟随当前主题，带图标圆与入场动画。
- **五档权限**：仅对话 / 仅可查看 / 工作区内修改 / 完全权限 / 自动审查，真实控制本地文件读写、编辑、删除、搜索与命令执行。
- **会话与工作区**：白色“新会话”按钮（或 `Ctrl+K`）新建并打开空会话；多工作区、工作区指令、最多 40 个资料（文本单个 ≤ 200 KB；图片支持 PNG / JPG / JPEG / WebP / GIF / BMP / AVIF，原图 ≤ 6 MB、自动压缩后 ≤ 1 MB、工作区图片总量约 3 MB，列表带缩略图与预览）；工作区图片会随最近一条用户消息作为多模态输入发送，当前模型接口不支持图片时自动跳过图片并提示、改用纯文本继续；多个会话可同时独立生成，生成期间可自由切换设置 / 首页 / 其他会话并在侧栏看到运行中标记；历史会话搜索/重命名/归档/恢复/只读查看/删除；「设置 → 归档对话」独立标签页支持搜索归档记录并随时恢复回原工作区。
- **GitHub 查询**：仓库搜索与分页、排序、详情与 README 摘要、Issue / PR、一键引用到对话；可选 GitHub Token（只发往 `api.github.com`）。
- **子智能体**：手动派发或对话内 `spawn_subagent` / `spawn_subagents` 并行派发，独立上下文与工具权限，支持轨迹查看与结果引用。
- **上下文自动压缩**：接近阈值自动把较早消息合并为累计摘要，也可手动压缩；完整对话仍保留在界面中。
- **技能与快捷任务**：`/` 命令菜单、自定义技能、快捷任务模板一键新建会话。
- **备份与迁移**：导出 JSON 备份（不含 API Key / GitHub Token）、粘贴 JSON 导入、清空全部数据；插件开关、配置与表单结构随备份一起保存。
- **默认密钥保护**：可选择“在本机记住 API Key / GitHub Token”；关闭后立即从快照移除，导出备份永远不含 Key/Token。
- **插件平台 2.0（v1.2）**：侧栏「插件」页把外部能力像插槽一样插进工作台——清单 v2（`capabilities` + `contributes`）强制能力门控；四类 UI 插槽（右栏 Tab / 设置页卡片 / 输入区动作 / 结果渲染器）支持只读与交互视图；安装、升级、回滚、禁用隔离，升级失败自动回滚；官方 3 示例 + 插件模板 + 明确预检；同时兼容 DSH / Cordis 旧插件、8 个兼容垫片与 `node:fs` 沙箱。
- **核心插件转换服务（Rust 底层架构，不再是插件卡片）**：转换器迁入 `rust/src/converter.rs`，由 `/api/framework/convert/analyze` 与 `/api/framework/convert/run` 提供核心服务，插件页不再把它当插件展示；安装与扫描流程遇到 CommonJS / ESM / DSH / 清单 v2 / 无清单脚本时仍会自动调用它——改写 `require` / `module.exports` / 相对依赖 / JSON 导入、按需补齐 `events`、`stream` 等本地垫片、生成或升级 `plugin.json`，预检通过后植入；原始目录不改动，阻断项会明确写出原因。
- **多语言运行时与排障 `polyglot`（Rust 底层核心，始终启用）**：不局限于 Rust——内置 26 项运行时/工具链探测（Node/npm/pnpm/yarn/bun、Python/pip、Java/javac/mvn/gradle、.NET、GCC/G++/Clang/MSVC、CMake、Go、Ruby、PHP、Rust），支持 10 种主流语言项目的 `detect / analyze / run / troubleshoot`：识别主语言、框架、入口与 `install/build/run/test/lint` 推荐命令；按 `task` 自动选择对应包管理器执行并回传退出码/日志；对 14+ 类跨语言报错（模块缺失、端口占用、JDK 版本、链接错误、SDK/包缺失等）给出分类、证据与修复建议；已接入内置技能 `/polyglot`、主/子智能体提示词、五档权限与运行中心。
- **平台工具内核（v1.1）**：原生工具与插件 / GitHub / 子智能体 / 内置外部工具统一走 ToolHost 六段流水线，JobCenter 记录任务状态、日志、进度、产物与失败原因，SSE 实时推送，审计日志按 JSONL 保存并可一键导出；前端“运行中心”集中查看、审批、取消任务与打开产物。
- **Rust 原生无头浏览器插件（内置）**：不引入 Node / Playwright / 内置 Chromium，复用系统 Edge / Chrome 的 headless 模式与一次性临时 profile；单一 `browser` 工具覆盖打开网页、紧凑快照、元素引用操作、截图与脚本执行，接入五档权限、自动审核、运行中心与审计，插件页显示为内置原生能力卡片。

## v1.1 平台工具内核与运行中心

v1.1 的重点是把“工具如何在平台里安全运行”做扎实，界面保持白色 UI 与原有布局，只新增一个侧栏「运行中心」入口。

### Rust 内核模块

| 模块 | 职责 |
| --- | --- |
| `rust/src/tools.rs`（ToolHost） | 统一工具注册表 `catalog()`；22 个原生工具描述符（v1.1 的 11 个 + v1.3 统一的 `skill` 技能中枢 + v1.4 知识层工具 + v1.5 的 `http_fetch / transcribe_audio / daily_brief`；旧 9 个技能/知识/设计工具名仅保留为后端兼容别名，不进入目录与模型工具表）；外部工具注册与 `track` 生命周期（`begin / log / progress / artifact / finish / cancel / review`）；固定执行流水线 `validate → policy → autoReview 复核/approval → execute → envelope → audit`；`autoReview` 权限强制要求 `reviewed:true`，否则以 `AUTO_REVIEW_REQUIRED` 拒绝；`phase:"review"` 记录自动审查拒绝/失败；旧 `/api/fs/*`、`/api/exec` 通过 `legacy_execute` 继续走 ToolHost |
| `rust/src/policy.rs`（PermissionBroker） | 五档权限 × 工具来源/类别判定：`chat` 全部拒绝；`readOnly` 仅 read 与外部工具；`workspaceWrite` 追加工作区内 write；`fullAccess`（无需审核）/ `autoReview`（自动审查器复核）允许命令与全部工具；内置四项核心能力按动作再分层（浏览器只读动作允许 `readOnly`，交互/脚本需 `workspaceWrite`；电脑操作 `list_apps / list_windows / state / screenshot / close` 允许 `readOnly`，`activate / click / type / press / set_value / scroll / drag` 需 `workspaceWrite` 及以上；诊断静态 `baseline / verify` 允许 `readOnly`，带 `command` 需 `fullAccess / autoReview`；多语言 `detect / analyze / 静态 troubleshoot` 允许 `readOnly`，`run` 与带 `command/task` 的 `troubleshoot` 需 `fullAccess / autoReview`）；返回稳定错误码（`PERMISSION_DENIED`、`WORKSPACE_SCOPE_DENIED`、`UNKNOWN_MODE` 等） |
| `rust/src/jobs.rs`（JobCenter） | 任务状态 `queued / running / waiting_approval / succeeded / failed / cancelled`；进度（0–100）、日志、产物、失败原因、取消标记、超时、审批挂起与恢复、已结束任务清理、`metrics`（运行中数量与最近完成任务）；审批/审核字段支持 `pending / approved / denied / auto（无需审核） / reviewed（已复核） / review_failed（审核失败） / review_required（未复核）` |
| `rust/src/events.rs`（EventBus） | 内存环形事件队列（保留最近 600 条，单调递增 `seq`）；事件类型 `job.created / job.updated / job.progress / job.cancel_requested / job.finished / tools.updated`；`/api/events` 为 SSE 实时流（20 秒轮换连接，5 秒心跳） |
| `rust/src/audit.rs`（Audit） | 追加写入 `%LOCALAPPDATA%\boundlss\audit\tool-audit.jsonl`（`BOUNDLSS_DATA_DIR` 可覆盖数据根）；每条记录含 `at / jobId / tool / source / title / mode / sessionId / argsSummary / summary / approval / allowed / ok / state / code / error / resultSummary / durationMs / startedAt / endedAt / reviewed`；支持 `tail` 与 JSONL 导出 |
| `rust/src/browser.rs`（内置无头浏览器） | 零外部 crate 依赖的原生浏览器驱动：自动查找系统 Edge / Chrome，headless 启动与一次性临时 profile，手写最小 RFC6455 WebSocket + CDP；页面快照、稳定元素引用、点击/输入/按键/选择/滚动/等待/前进后退/刷新/脚本执行/PNG 截图；新标签页附着与对话框自动关闭；后台保活、空闲 5 分钟自动回收与 Windows Job Object 退出清理 |
| `rust/src/computer.rs`（原生电脑操作） | 零外部 crate 依赖的 Win32 桌面驱动：`EnumWindows` + 进程路径枚举应用/窗口；`EnumChildWindows` 读取 Win32 控件树与 `e1/e2…` 引用；归一化坐标 0–1000；`PrintWindow`/`BitBlt` + 手写 PNG 编码器输出窗口截图；`SendInput` 鼠标点击/拖拽/滚轮、Unicode 文本、组合键、`WM_SETTEXT` 控件赋值；`close` 仅清除会话绑定，不关闭真实窗口 |
| `rust/src/diagnose.rs`（诊断与修复基线） | 原生故障诊断证据工具：采集 git HEAD/分支/改动/diff 统计；可选复现命令复用 `run_command` 的 PowerShell 执行器（同超时/取消/进程树清理）；FNV-1a 64 位稳定指纹；分类 `baseline-only / reproduced / timeout / environment-error / passed`；证据 JSON 写入 `%LOCALAPPDATA%\boundlss\diagnose\`；`verify` + `baseline_fingerprint` 输出 `matchesBaseline` |
| `rust/src/polyglot.rs`（多语言运行时与排障） | 零外部 crate 依赖：一次性索引 PATH + 并行探测 26 种运行时/包管理器/编译器版本；扫描项目（BFS 深度 6、最多 3200 文件，跳过 `node_modules/target/.git` 等）识别 10 种语言、框架、入口与依赖清单；生成五类推荐命令；复用受控 PowerShell 执行器运行并返回退出码/日志；14+ 条跨语言错误规则输出分类、证据与修复建议 |
| `rust/src/converter.rs`（核心插件转换服务） | 由原 `plugins/plugin_convert.rs` 迁入核心架构：识别 CommonJS / ESM / DSH / 清单 v2 / 无清单脚本，改写模块/依赖、补齐垫片、生成清单并经同一套预检植入；对外只作为 `/api/framework/convert/analyze|run` 核心服务，`/api/plugins/convert/*` 已移除 |
| `rust/src/framework.rs`（核心框架元数据） | 声明 `boundlss-core-rust` 3.1 的四项底层能力（`browser-operator` / `computer-operator` / `coding-diagnose-fix` / `polyglot-runtime`）、`coreServices`（`plugin-converter`）、对应原生工具、启停设置槽、动作与只读动作列表及内置方法论提示词；供 `/api/framework`、`/api/health`、OpenAPI 与工具目录复用 |
| `rust/src/perf.rs`（常驻热核与性能） | 零依赖热路径：64 字节对齐 `MailboxSlot`（seq 8B + req_id 8B + opcode 2B + flags 2B + len 4B + 40B 负载，`const` 断言恰好 64B）、64 槽 SPSC 环、256 项预注册 opcode 热核表、`Local\boundlss.mailbox.v1` 共享内存（64B 头部 + 64B 消息槽，魔法/版本/长度校验、`WaitOnAddress` 阻塞唤醒、`WakeByAddressSingle` 通知）、启动阶段时间线（入口→单实例→信箱→MCP 预热→服务绑定→窗口创建→WebView 环境/控制器→导航/界面就绪）与 TSC/QPC 微基准（热核分发、两线程信箱乒乓、p50/p95/p99/p999）；`--background` 预热隐藏窗口并常驻托盘 |

### 统一 ToolDescriptor

每个工具（原生与外部）都有统一描述符：

`id`、`source`（`native / github / plugin / subagent / builtin / mcp`）、`inputSchema`、`outputSchema`、`sideEffect`（`read / write / delete / execute / network / system` 等）、`timeout`（毫秒）、`cancellable`、`parallelSafe`、`requiredPermission`（`read / write / command / browser / computer / diagnose`）、`renderer`；另附 `title`、`description`、`class` 用于运行中心展示。MCP 工具描述符带来源侧完整 `inputSchema`。

22 个原生工具（下表为 v1.1 原有的 11 个；v1.3 新增统一的 `skill` 技能中枢，覆盖 `auto` 自动选技能并加载正文、`list`、`read`、`search`、`doctor`、`hig`、`web`、`contrast`、`tokens`、`a11y`，旧 9 个工具名仅作兼容别名；v1.4 新增知识层工具 `memory / session_search / plan_canvas / cron / document_convert / solver / writing_voice_stats`；v1.5 新增 `http_fetch / transcribe_audio / daily_brief`）：

| 工具 | 标题 | 类别 / 所需权限 | 副作用 | 超时 | 可取消 | 并行安全 | 渲染器 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `fs_list` | 列出目录 | read / read | read | 15 s | 否 | 是 | `file-list` |
| `fs_read` | 读取文件 | read / read | read | 15 s | 否 | 是 | `file-read` |
| `fs_search` | 搜索目录 | read / read | read | 10 s | 是 | 是 | `search-results` |
| `fs_write` | 写入文件 | write / write | write | 15 s | 否 | 否 | `file-write` |
| `fs_edit` | 编辑文件 | write / write | write | 15 s | 否 | 否 | `file-edit` |
| `fs_delete` | 删除文件 | write / write | delete | 15 s | 否 | 否 | `file-delete` |
| `run_command` | 运行 PowerShell | command / command | execute | 60 s | 是 | 否 | `terminal` |
| `browser` | 无头浏览器 | browser / browser（按动作分层） | network | 45 s | 是 | 否 | `browser` |
| `computer` | 电脑操作 | computer / computer（按动作分层） | system | 30 s | 是 | 否 | `computer` |
| `diagnose` | 诊断与修复基线 | diagnose / diagnose（按命令分层） | execute | 60 s | 是 | 否 | `diagnose` |
| `polyglot` | 多语言运行时与排障 | diagnose / diagnose（按动作分层） | execute | 90 s | 是 | 否 | `polyglot` |

外部工具来源：`github`、`plugin`、`subagent`、`builtin`、`mcp`。前端调用 `POST /api/tools/track` 以 `phase:"begin"` 注册并创建任务（拒绝 `native` 重名与非法工具名），执行期间可追加 `log / progress / artifact`，结束时 `finish` 写入标准结果；插件工具、GitHub 查询、子智能体调用全部进入 JobCenter 与审计。

## v1.2.1 新能力：Rust 核心框架 3.1、多语言运行时与设置中心

v1.2.1 把平台最关键的执行能力从“插件/提示词”提升为**编译进 `boundlss.exe` 的底层架构**：`framework.rs` 统一声明四项能力与一项核心服务，插件页只保留三张可启停原生能力卡片（无头浏览器 / 电脑操作 / 诊断与修复基线），多语言运行时始终启用，插件转换器不再作为插件卡片出现；同时 MCP 服务与归档对话迁入「设置」独立标签页，信息架构更符合直觉。

### Rust 核心框架四项底层能力（`browser` / `computer` / `diagnose` / `polyglot`）与核心转换服务

四项能力不是散落的提示词文件，也不是可选的 JS 插件：它们由 `rust/src/framework.rs` 统一声明为 `boundlss-core-rust` 3.1 底层框架，分别编译进 `browser.rs`、`computer.rs`、`diagnose.rs`、`polyglot.rs`，与 ToolHost、五档权限、JobCenter、EventBus、审计、运行中心、主/子智能体工具表及内置技能（`/browser`、`/computer`、`/bugfix`、`/polyglot`）完全打通。`GET /api/framework` 与 `/api/health.framework` 暴露 4 项能力与 `coreServices`（`plugin-converter`）；插件页只保留「无头浏览器」「电脑操作」「诊断与修复基线」三张可启停原生能力卡片（`settings.enableBrowser / enableComputer / enableDiagnoseFix`，默认开启），`polyglot` 作为始终启用的底层工具不占插件位，转换器也不再作为插件卡片出现。桌面版无外部插件时插件页统计仍显示「已植入 3 / 运行中 3 / 工具 3 / 提示词·钩子 3」（只统计三张可启停内置能力卡，`polyglot` 与转换内核不占插件统计）。

#### 无头浏览器 `browser`（`rust/src/browser.rs`）

- **零额外运行时**：不安装 Node / Playwright / Chromium，直接复用本机已安装的 Microsoft Edge 或 Google Chrome（`BOUNDLSS_BROWSER_EXE` 可指定可执行文件）；Rust 侧手写最小 RFC6455 WebSocket 与 CDP 驱动，随 `boundlss.exe` 一起编译，约几十 KB 源码增量的“小体量、高效率”路线。
- **统一单工具 `browser`**：动作覆盖 `open`（打开网页并返回紧凑快照）、`read`、`click`、`type`、`press`、`select`、`scroll`、`wait`、`back`、`forward`、`reload`、`eval`、`screenshot`、`close`，避免工具表膨胀；AI 只需记住一个工具与一套动作参数。
- **紧凑页面快照**：`open` / `read` 返回页面标题、URL、正文（默认最多 4000 字符，可用 `max_chars` 200–20000 调整）与最多 60 个可交互元素列表（`e1`、`e2`… 稳定引用 + 标签/类型/名称），模型用引用即可操作，无需解析原始 HTML。
- **元素引用与选择器**：`click` / `type` / `press` / `select` 支持快照 ref 或 CSS selector；页面内 `window.__blssBrowse` 保持 ref 稳定；`target="_blank"` 新标签页自动附着到同一会话，JS 对话框自动关闭，下载被禁止。
- **截图与产物**：`screenshot` 保存 PNG 到 `%LOCALAPPDATA%\boundlss\browser\shots\`，并作为 `image` 类型产物进入 JobCenter 与运行中心，可直接点击打开；支持 `full_page` 整页截图。
- **后台保活与清理**：无头浏览器首次调用才启动（不拖慢程序启动），之后后台复用；空闲 5 分钟自动回收；Windows Job Object（`KILL_ON_JOB_CLOSE`）保证 boundlss 退出后不残留浏览器进程。
- **五档权限 × 自动审核联动**：
  - `chat`：拒绝所有浏览器调用；
  - `readOnly`：仅允许只读动作 `open / read / screenshot / wait / scroll / back / forward / reload / close`；
  - `workspaceWrite` / `fullAccess` / `autoReview`：允许交互与脚本动作 `click / type / press / select / eval`；其中 `autoReview` 仍由 ToolHost 强制 `reviewed:true` 门控，未复核返回 `AUTO_REVIEW_REQUIRED`，`fullAccess` 自动免审。
- **全链路接入**：浏览器调用同样经过「参数校验 → 权限判定 → 自动审查/审批 → 执行 → 标准结果封套 → 写入审计」，每次动作生成 JobCenter 任务、日志、失败原因与审计记录；插件页显示「无头浏览器 · Rust 原生 · 内置 · 开箱即用」原生能力卡片。

#### 电脑操作 `computer`（`rust/src/computer.rs`）

- **零外部 crate 的 Win32 桌面驱动**：`list_apps / list_windows` 通过 `EnumWindows` 枚举可见顶层窗口并读取进程路径、标题、类名、屏幕矩形、pid/exe、最小化/前台状态，支持按进程名、路径、标题、类名或 `pid:1234` 片段筛选应用；`state` 通过 `EnumChildWindows` 读取 Win32 控件树，返回 `e1/e2…` 引用与屏幕坐标。
- **坐标与动作**：`activate / click / type / press / set_value / scroll / drag / close` 共 12 个动作；坐标统一按目标窗口归一化 0–1000（`x=0` 最左、`y=0` 最上、`500` 居中），有 `ref` 时优先使用控件中心；输入基于 `SendInput`（左/右/中键、滚轮、拖拽插值、Unicode 文本、`ctrl/alt/shift/win` 组合键、F1–F24 等），`set_value` 用 `WM_SETTEXT`。Chromium/Electron/游戏自绘界面子控件不完整时，先 `screenshot` 再用归一化坐标操作。
- **截图产物**：`screenshot` 用 `PrintWindow(PW_RENDERFULLCONTENT)`（失败回退 0 / `BitBlt`）+ GDI 位图 + 手写 PNG 编码器保存到 `%LOCALAPPDATA%\boundlss\computer\shots\shot-<毫秒>.png`，进入 JobCenter 作为 `image` 产物；窗口最长边超过 1600 时自动等比缩略。
- **五档权限**：`chat` 全部拒绝；`readOnly` 只允许 `list_apps / list_windows / state / screenshot / close`；`activate / click / type / press / set_value / scroll / drag` 需要 `workspaceWrite` 及以上，`autoReview` 仍强制 `reviewed:true`。`close` 只清除会话窗口绑定与控件引用，**不会关闭任何真实窗口**。
- **安全边界**：不注入进程、不读写其他进程内存；每次调用进入统一任务、日志、审计与运行中心；插件页卡片可一键停用，停用后 AI 工具定义与子智能体工具表摘除 `computer`，直接调用返回 `PLUGIN_DISABLED`。

#### 诊断与修复基线 `diagnose`（`rust/src/diagnose.rs`）

- **故障基线 / 复验**：`action=baseline | verify`；采集 git HEAD、分支、工作区是否脏、`git status`、`git diff --stat` 与暂存区统计，并可选运行复现/测试命令（复用 `run_command` 的 PowerShell 执行器、同一超时/取消/进程树清理实现）。
- **稳定指纹与分类**：对「命令 + 退出码 + 超时标志 + stdout + stderr」计算 FNV-1a 64 位指纹（无命令时对 git 静态状态计算）；分类为 `baseline-only / reproduced / timeout / environment-error / passed`，明确标记 `failureObserved`；`verify` 传入 `baseline_fingerprint` 输出 `matchesBaseline`，判断失败特征是否仍在。
- **可审计证据**：每次调用写出 `%LOCALAPPDATA%\boundlss\diagnose\diagnose-<action>-<毫秒>.json`，作为 `file` 产物进入任务与运行中心；配合 `fs_read / fs_search / fs_edit / fs_write / 检查点` 完成「保留失败证据 → 定位根因链 → 根因级修复 → 原入口复验」。
- **五档权限**：`chat` 全部拒绝；`readOnly` 允许无 `command` 的静态 `baseline / verify`；带 `command` 需要 `fullAccess / autoReview`（`workspaceWrite` 拒绝并提示命令执行权限）；`autoReview` 仍要求 `reviewed:true`。内置技能 `/bugfix` 与主/子智能体系统提示词同步注入该方法论。

#### 多语言运行时与排障 `polyglot`（`rust/src/polyglot.rs`）

- **面向老牌语言的 AI 也能分析 / 运行 / 排障**：不限 Rust——`action=detect` 一次性索引 PATH 并并行探测 26 项工具链版本（Node / npm / pnpm / yarn / bun、Python / pip（含 `py -3` 回退）、Java / javac / mvn / gradle、.NET SDK、GCC / G++ / Clang / MSVC cl / MSBuild / CMake / Make、Go、Ruby / Bundler、PHP / Composer、rustc / cargo），列出可用项、命令、路径与版本。
- **项目分析 `analyze`**：扫描目录（深度 6、最多 3200 个文件，自动跳过 `node_modules / target / dist / build / .git / .venv` 等），按扩展名与清单识别 10 种语言（JavaScript/TypeScript、Python、Java、Kotlin、C#/.NET、C/C++、Go、Ruby、PHP、Rust），推断框架（Express / Next / React / Vue / Django / Flask / FastAPI / Spring Boot / ASP.NET / CMake / Cargo / Laravel / Rails 等）、入口文件与依赖清单，生成 `install / build / run / test / lint` 五类推荐命令，并列出缺失工具链与安装建议。
- **受控运行 `run`**：传 `command` 直接运行，或传 `task`（可配 `language`）由平台自动解析对应语言的主流包管理器命令（如 `npm test`、`python -m pytest`、`mvn test`、`dotnet test`、`go test ./...`、`cargo test`）；复用 `run_command` 的 PowerShell 执行器与 Job Object 进程树管理，返回退出码、耗时、stdout/stderr、`resolvedFromTask` 与失败排障提示。
- **跨语言排障 `troubleshoot`**：可组合项目分析、可选执行与 `error` 报错文本（离线静态分析也可），内置规则覆盖 Python 模块缺失、Node 模块缺失、端口占用、Java classpath / JDK 版本、.NET SDK 或 NuGet、C/C++ 链接器 / 头文件、Go 模块、Ruby gem、PHP 依赖、命令不存在、权限拒绝、路径缺失、语法/编译错误、测试失败、命令超时等；返回 `likelyCategory / hints / evidence / suggestions` 与 `下一步` 建议。
- **五档权限**：`chat` 全部拒绝；`readOnly` 允许 `detect / analyze` 与不带 `command/task` 的静态 `troubleshoot`；`run` 及带 `command/task` 的 `troubleshoot` 需要 `fullAccess` 或 `autoReview`（`workspaceWrite` 拒绝）；`autoReview` 仍需 `reviewed:true`。结果同步写入 JobCenter 日志与 JSONL 审计。

### 设置中心归位：MCP 服务与归档对话

- **设置 → MCP 服务**：v1.2.1 把「MCP 双向桥」管理面板从插件页彻底移除，迁入设置弹窗独立标签页（仅本地桌面版显示，打开标签时自动拉取 `/api/mcp/list`）。可添加 stdio MCP 服务（名称 / 命令 / 参数 / 工作目录 / 超时）、全部重连、单个重连、行内二次确认移除；显示连接状态、工具数、最近错误与已暴露工具 chip。连接失败保留配置并显示原因，不拖垮主界面；配置独立保存、即时生效。
- **设置 → 归档对话（豆包 / DeepSeek Harness 同款）**：侧栏每条会话悬停即可一键归档，归档后从工作区会话列表收起但不删除任何消息；归档入口位于设置弹窗独立标签页并带数量角标，支持标题 / 工作区 / 消息内容搜索，每条展示最后一条消息预览、条数与归档时间。点击「查看」关闭设置并以只读方式打开完整历史（顶部归档提示条含「返回归档」与恢复按钮，底部恢复栏，禁止发送 / 重新生成 / 重命名），可随时「恢复」回原工作区继续对话，或二次确认永久删除并返回设置归档页。归档状态写入本地快照与 JSON 备份，旧备份自动兼容为未归档，已归档会话不会在重启时被自动打开。
- **回答框架与回复体验升级**：`agent.js` 用自适应「回答框架」取代旧版强制 `**思考链**/**结论**` 模板，并在设置 → 生成与压缩提供回复风格（自动 / 精简 / 标准 / 详细）；`markdown.js` + `syntax.js` 新增嵌套列表、任务清单、callout 提示块、单列/多列对齐表格、转义表格单元格、安全远程图片（失败回退链接）、双反引号行内代码、代码标题/语言标签与本地语法高亮；`ui.js` / `events.js` 新增执行过程折叠摘要、紧凑工具卡、复制成功反馈、停止后原消息续写、错误分类提示与操作、自动升级通知卡、回到底部按钮；所有历史消息与流式消息共用同一渲染管线。
- **体验精修：回到底部融入主题、工作区图片资料与后台多会话并发**：
  - **回到底部**：`renderChatView()` 新增 `.chat-stage` 包裹滚动区与按钮，按钮改为 `left:50%` 居中悬浮、30px 胶囊高度，使用 `color-mix` 混合主题输入区底色/描边、主题阴影 tint 与 `backdrop-filter`，内部新增 `.scroll-bottom-ic` 图标圆与「回到底部」文案，带 `scroll-bottom-enter` 入场动画；消息区底部预留 32px 避免遮挡最后一条消息。
  - **工作区图片资料**：`events.js` 的 `addFilesToWorkspace()` 区分图片与文本，按 6 MB 原图上限、约 3 MB 工作区图片总量、最多 40 个资料校验；大于 320 KB 的图片用 canvas 最长边 1280 自动压缩（WebP 0.82 优先，必要时回退 JPEG 0.82，压缩后 ≤ 1 MB），以带 `dataUrl / width / height / mime / storedBytes` 的 `kind:"image"` 记录保存；`ui.js` 渲染 42px 缩略图、资料元信息与可展开图片预览；`agent.js` 经 `workspaceImageFiles()` / `attachWorkspaceImagesToMessages()` 把最近 4 张工作区图片附加到最后一条用户消息（`image_url` 多模态 part），图片不再拼入系统提示词，`computeContextState()` 每张图片计 850 tokens；`api.js` 的 `streamChat()` 遇到接口返回图片不支持类 400 错误时，自动剥离图片 part 并附加「当前模型接口不支持图片输入，已跳过工作区图片内容，仅使用文字继续」重试一次，`runTurn()` 捕获 `imagesDropped` 并 toast 提示。
  - **后台并发生成**：`state.js` 的 `generating` 新增 `bySession` 映射与 `beginGeneration / updateGeneration / finishGeneration / getGenerationForSession / isGeneratingSession / anyGenerating / activeGenerationSessionIds / resetGeneratingState`，保留兼容聚合字段；`runTurn()` 按会话独立运行、阶段计时与流式渲染仅在当前会话可见时刷新，后台会话继续累积内容；`events.js` 移除设置、首页、新建会话、打开其他会话、运行快捷任务/技能等全局拦截，仅保留当前会话发送/重新生成/压缩/权限切换的会话级限制，删除/归档运行中会话及工作区时给出针对性提示；`ui.js` 的侧栏会话行用 `.session-running` 旋转指示器与 `.is-running` 高亮，聊天输入区仅在本会话生成时显示停止按钮；`platform-local.js` 以 `anyGenerating()` 决定持久化与 `resetGeneratingState()` 水合。
- **设计原则**：连接配置（MCP）与数据管理（归档）归「设置」；第三方扩展归「插件页」；执行能力、底层框架与回答质量归「Rust 内核 / 运行中心 / 内置助手」。

### 固定执行链路与标准结果封套

所有工具调用由平台按固定链路处理：

**参数校验 → 权限判定 → 自动审查/审批 → 执行 → 标准结果封套 → 写入审计日志**

- 参数校验失败返回 `INVALID_ARGS`；未知工具 `UNKNOWN_TOOL`；未知权限 `UNKNOWN_MODE`；越界写入 `WORKSPACE_SCOPE_DENIED`。
- **自动审查联动**：`autoReview` 权限下，前端先调用当前模型审查工具调用；放行时向 `/api/tools/execute` 或 `/api/tools/track (phase:"begin")` 传 `reviewed:true`，任务审批状态记为 `reviewed`（运行中心显示「自动审查：已复核」）；拒绝/失败时以 `phase:"review"` 写入失败任务（`AUTO_REVIEW_DENIED` / `AUTO_REVIEW_FAILED`，审批状态 `denied` / `review_failed`），工具不执行且审计 `allowed:false`。若绕过前端直接以 `autoReview` 调用但未带 `reviewed:true`，ToolHost 返回 `AUTO_REVIEW_REQUIRED` 并拒绝执行。
- **完全权限无需审核**：`fullAccess` 任务审批状态为 `auto`，运行中心显示「完全权限：无需审核」；其他非审查权限显示「无需审核」，不弹审批步骤。
- `POST /api/tools/execute` 传入 `approvalMode:"required"`（或 `requireApproval:true`）时，任务进入 `waiting_approval` 并返回 HTTP 202 与 `pending` 封套；`POST /api/jobs/approve` 批准后在后台线程执行，拒绝后以 `APPROVAL_DENIED` 取消并写入审计；运行中心显示「人工审批：待审批 / 已批准 / 已拒绝」。
- 标准结果封套字段：`ok / jobId / tool / source / state / code / error / durationMs / startedAt / endedAt / approval / artifacts / logs / result`。
- 审计记录覆盖成功、失败、参数错误、权限拒绝、自动审查通过/拒绝/失败/未复核、审批通过/拒绝、外部工具、取消与旧 API 兼容调用（`sessionId:"legacy"`）。

### JobCenter、SSE 与崩溃恢复

- 任务状态：`queued`、`running`、`waiting_approval`、`succeeded`、`failed`、`cancelled`；终态清理只移除已结束任务。
- 取消：`POST /api/jobs/cancel` 立即设置取消标记并返回（实测约 16 ms）；`run_command` 使用 Win32 **Job Object**（`KILL_ON_JOB_CLOSE`）托管 PowerShell 进程树，执行器 10 ms 轮询检测取消，取消或超时直接 `TerminateJobObject` 终止整棵进程树，端到端远低于 1 秒。
- 刷新恢复：前端刷新页面后通过 `/api/jobs/list` 与 `/api/events` 重新接回未完成任务、日志、进度与产物；SSE 重连优先使用浏览器 `Last-Event-ID`（而不是 URL 中的 `since=0`），不会每 20 秒重放整段事件；同时提供 `/api/events/poll?since=` 兜底。
- 运行中心：侧栏「运行中心」列出任务与统计卡（运行中、等待审批、成功、失败、已取消、总数），可按状态筛选、搜索；任务卡展示权限档位、参数摘要、进度条、耗时、日志数、产物与审核/审批 chip（人工审批 / 自动审查 / 完全权限无需审核）；详情面板展示标准封套、执行日志、产物按钮与审批备注；等待审批任务可批准/拒绝，运行中任务可取消；底部「工具调用审计」表格含「审核」列，可刷新并「导出 JSONL」。界面（运行中心副标题、首页底部、关于面板）不显示版本号。
- 托盘联动：托盘提示同步显示运行中任务数（如 `boundlss · 后台运行中 · 2 个任务运行中`）；任务结束时弹出气泡通知（成功/失败/取消与工具名）。

### v1.1 实机截图

| 运行中心：任务列表、日志、封套与产物 | 运行中心：工具调用审计与 JSONL 导出 |
| --- | --- |
| ![运行中心](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-run-center.png) | ![审计面板](https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/screenshot-run-center-audit.png) |

### v1.1 验收结果（2026-12-26）

- **五档权限 × 工具矩阵**：5 档权限 ×（7 个原有原生工具 + 4 类外部工具）= **55 格全部通过**；`chat` 全部拒绝；`readOnly` 允许读取与外部工具、拒绝工作区写入与命令；`workspaceWrite` 允许工作区内写入、拒绝命令；`fullAccess` / `autoReview` 全部允许；拒绝场景校验错误码且磁盘未被修改。内置无头浏览器另以真实 Edge headless 全链路验收：`chat` 拒绝、`readOnly` 允许 `open / read / screenshot / wait / close` 并拒绝 `click / type / select / eval`、`workspaceWrite` 完成点击/输入/选择/脚本、`autoReview` 未复核返回 `AUTO_REVIEW_REQUIRED` 且 `reviewed:true` 放行、`fullAccess` 自动免审。
- **Rust 核心框架验收（browser / computer / diagnose）**：`GET /api/framework`、`/api/health.framework`、OpenAPI `x-boundlss.frameworkCapabilities` 与工具目录一致性；`computer` 在 `readOnly` 下真实枚举顶层窗口、读取控件树并输出 PNG 截图产物，`chat` 拒绝、`readOnly` 拒绝交互动作（`PERMISSION_DENIED`），`close` 不关闭真实窗口；`diagnose` 验证静态基线指纹与 JSON 证据、`workspaceWrite` 拒绝复现命令、`autoReview` 未复核拦截、`fullAccess` 下通过/失败/超时分类与 `verify` 指纹比对；插件页三张原生卡片启停、统计与设置持久化；前端工具定义/权限/子智能体/提示词随开关显隐。
- **刷新恢复**：真实启动 `--server-only` 实例，创建长命令任务后重新查询列表与详情可接回运行中任务、日志与产物。
- **取消时效**：`/api/jobs/cancel` 响应快于 500 ms，执行器 1 秒内感知并终止进程树（实测 API 约 16 ms、执行器约 10 ms 轮询）。
- **审计导出**：`/api/audit/export` 返回 `application/x-ndjson` 与 `Content-Disposition: attachment; filename="boundlss-tool-audit.jsonl"`，每条记录字段完整。
- 自动化测试：全套 106 项测试通过（含 `kernel.test.mjs` 内核子验收、autoReview 联动、内置无头浏览器全链路、原生电脑操作与诊断基线验收、`v12.test.mjs` 的 MCP 双向桥 / 检查点回滚 / OpenAPI 健康巡检与 `/api/framework`、`v13.test.mjs` 的证据式写入门禁 / 技能通道 / 离线知识包 / 预检信任边界 / 统一技能中枢单插件验收、`v15.test.mjs` 的 DSH 0.4 兼容 RPC / 长期记忆冻结与会话检索 / Plan Canvas 批注与 verdict / cron 零模型调用预检 / 技能体检归档恢复 / 评测比较与激活回滚 / `http_fetch` / `daily_brief` / `transcribe_audio` / 本地能力包与前端交互验收、核心逻辑层的工作区图片多模态上下文与纯文本回退、多会话独立生成状态，以及界面层的图片上传/预览/持久化、后台生成中导航并并发启动第二会话、回到底部结构断言、运行中心、插件插槽、设置内 MCP 管理 UI、归档对话与「+ → 计划/目标」运行时绑定全流程 UI 集成测试）。

## v1.2.0 基础能力：MCP 双向桥、工作区检查点与 OpenAPI（v1.2.1 沿用）

### MCP 双向桥（`rust/src/mcp.rs`）

- **客户端（stdio → ToolHost）**：持久子进程 + 读取线程 + 请求超时（默认 20 s，可配 1–120 s）；握手 `initialize` → `notifications/initialized` → `tools/list`（支持 `nextCursor` 分页）；发现的工具以 `id = mcp.<服务>.<工具>`、`source = "mcp"` 注册进 ToolHost，描述符带完整 `inputSchema`，模型工具表、权限矩阵、自动审查 / 审批、JobCenter、审计与运行中心全部复用同一执行链。
- **前端管理面板（设置 → MCP 服务）**：MCP 管理面板不再出现在插件页，而是迁入设置弹窗独立的「MCP 服务」标签页（仅本地桌面版显示，打开标签时自动拉取 `/api/mcp/list`），采用适配弹窗宽度的紧凑布局；可添加服务（名称、启动命令、参数、工作目录、超时）、全部重连、单个重连与行内二次确认移除；显示连接状态、工具数、最近错误与已暴露工具 chip；移除服务会立即断开进程并把工具从模型工具表与 ToolHost 中摘除。连接失败时保留配置并显示原因，不会拖垮主界面。配置独立保存、即时生效，无需点击「保存设置」。
- **配置持久化**：服务配置保存在 `<数据根>\mcp\servers.json`（默认 `%LOCALAPPDATA%\boundlss\mcp\servers.json`），启动时按缓存水合已发现的工具；删除配置或服务即彻底清理。
- **服务端（`POST /api/mcp/rpc`）**：本地 JSON-RPC 2.0 端点，支持 `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call`，可被外部 MCP 客户端直接调用；`tools/call` 默认 `readOnly`，可通过 `params._meta.mode` / 顶层 `mode` 指定权限，仍经 ToolHost 权限判定、JobCenter 与审计执行。
- **API**：`GET /api/mcp/list`、`POST /api/mcp/add`、`POST /api/mcp/refresh`、`POST /api/mcp/remove`、`POST /api/mcp/call`、`POST /api/mcp/rpc`（除 `rpc` 的协议端点外均需 `X-Boundlss-Local: 1` 与同源 POST）。

### 工作区检查点与一键回滚（`rust/src/checkpoints.rs`）

- **自动快照**：`fs_write` / `fs_edit` / `fs_delete` 执行前按任务创建检查点，保存原文件内容 / 目录树 / `existed:false`（新建文件）信息；位于 `<数据根>\checkpoints\<任务号>\`。上限 **600 文件 / 32 MB**，超出时标记 `complete:false` 并拒绝回滚，避免“以为能回滚但只恢复了一半”。
- **回滚入口**：工具成功结果附带 `checkpoint` 元数据；运行中心任务详情显示检查点摘要行与「回滚此次修改」按钮（仅 `available:true` 且任务成功时出现）；回滚前逐项校验路径与备份完整性，禁止根路径与无效路径；已创建的新文件直接删除，已编辑 / 覆盖 / 删除的文件恢复原内容，并写入 `checkpoint.restored` 事件与 `checkpoint.restore` 审计记录。
- **API**：`GET /api/checkpoints/list`（最新优先，返回 `jobId / tool / createdAt / summary / complete / fileCount / byteCount / paths`）、`POST /api/checkpoints/restore`（`jobId`）；错误码 `CHECKPOINT_NOT_FOUND / CHECKPOINT_INCOMPLETE / CHECKPOINT_INVALID / CHECKPOINT_MISSING / CHECKPOINT_RESTORE_FAILED`。

### OpenAPI 3.1 与健康巡检（`rust/src/openapi.rs`）

- `GET /api/openapi.json`（无需本机标记）：返回 OpenAPI 3.1.0 文档，覆盖 `health / openapi / framework / tools / jobs / audit / checkpoints / mcp / events / proxy / fs / exec / plugins` 全部主要路径，含 `LocalMarker`（`X-Boundlss-Local`）安全方案与 `x-boundlss` 能力扩展（`toolHost:"v2"`、`checkpoints`、`mcpClient`、`mcpServer`、`plugins:"2.0"`、`computerOperator`、`codingDiagnoseFix`、`polyglotRuntime`、`pluginConverterCore`、`framework:"boundlss-core-rust"`、`frameworkCapabilities`）。
- `GET /api/framework`：`{ ok:true, engine:"boundlss-core-rust", version:"3.1", native:true, capabilityCount:4, capabilities:[{ id, name, tool, setting, engine:"rust", native:true, module, actions, readOnlyActions, summary, prompt }], coreServices:[{ id:"plugin-converter", role:"core-service", alwaysOn:true, module:"converter.rs", version, formats, endpoints, usedBy, summary }] }`，声明四项底层能力及内置方法论提示词，以及核心插件转换服务。
- `POST /api/framework/convert/analyze` / `POST /api/framework/convert/run`：核心插件转换服务的分析与转换植入接口（原 `/api/plugins/convert/*` 已移除）。
- `GET /api/health`：`{ ok:true, app:"boundlss", edition:"无界", version:"1.5.0", proxy:"https-only", toolHost:"v2", time, capabilities:{ toolKernel, checkpoints, mcpClient, mcpServer, openapi, plugins:"2.0", headlessBrowser, computerOperator, codingDiagnoseFix, polyglotRuntime, pluginConverterCore, skillChannel, skillPacks, designTools, doctor, sse, audit, hotCore, microMailbox, startupTrace }, framework:{ engine, version, native, capabilities, coreServices, tools }, endpoints:{ openapi, framework, mcpRpc, events, checkpoints }, permissionModes:[...], toolSources:[...,"mcp"] }`；未知 `/api/*` 返回 JSON 404。v1.4/v1.5 的本地知识层与可选能力包状态通过 `GET /api/capabilities/status` 查询（健康接口保持原字段不变，避免破坏旧客户端）。

## 系统托盘与后台运行

- **关闭即隐藏到托盘**：点标题栏关闭按钮、按 `Alt+F4` 或关闭任务栏预览窗格时，主窗口隐藏到系统托盘而不是退出。隐藏期间不销毁 WebView、不挂起内核，正在进行的对话、子智能体、插件任务与本地服务继续运行（`/api/health` 可访问）。
- **托盘菜单**：在任务栏通知区域右键 boundlss 图标，菜单为“打开 boundlss”与“退出 boundlss”；左键单击或双击托盘图标直接显示窗口。
- **任务联动（v1.1）**：托盘提示实时显示运行中任务数量（如 `boundlss · 后台运行中 · 2 个任务运行中`）；任务完成、失败或取消时弹出系统托盘气泡通知（带状态与工具名）；后台任务结束后计数自动回落。
- **再次启动唤醒**：窗口隐藏在托盘时，再次双击桌面快捷方式不会启动第二份程序，而是通知已有实例把窗口显示并置前。v1.3.0 优先通过 64 字节共享内存信箱（`Local\boundlss.mailbox.v1`）写入唤醒 opcode 并经 `WaitOnAddress` 唤醒常驻实例，失败时才回退窗口枚举；`boundlss.exe --background`（或 `--tray`）启动时窗口保持隐藏、WebView2 后台预加载并常驻托盘，首次双击即可瞬间显示已预热窗口，不再新建 WebView2。
- **启动性能面板**：设置 → 关于 → 「热核与启动性能」可查看进程内各阶段耗时（入口、单实例、热核信箱、MCP 预热、服务绑定、窗口创建、WebView 环境/控制器、页面加载、界面就绪），并一键运行微基准查看热核 opcode 分发与 64B 信箱往返的 p50/p99；同样的数据可通过 `GET /api/perf/report`、`POST /api/perf/bench` 获取。启动时间线自动写入 `%LOCALAPPDATA%\boundlss\logs\startup-trace.json`。
- **本机实测（2026-12-30，TSC 约 3.11 GHz，20000 次采样含 rdtsc 计时开销约 26 ns）**：热核 opcode 分发 p50 ≈ 13.5 ns / p99 ≈ 35.7 ns / mean ≈ 19.9 ns；64B 槽位两线程 SPSC 往返 p50 ≈ 255.6 ns / p99 ≈ 480 ns / mean ≈ 279.1 ns，两项均明显低于 1000 ns / 5000 ns 与 5000 ns / 20000 ns 的目标线；二次启动经共享内存信箱写入 `OP_WAKE_UI` 后约 0.1–0.3 s 退出（实测 83–288 ms），常驻实例 `wakeCount`/`lastWakeSeq` 递增并确认 `ackSeq`，全程只有 1 个 boundlss 进程。启动时间线可定位 `ShowWindow` 等待（当前 Win11 环境约 0.63 s，与桌面窗口管理器相关）以及 WebView2 控制器/导航阶段，便于后续继续优化冷启动。
- **后台预热启动示例**：`boundlss.exe --background`（或 `--tray`）启动后不立即弹窗，而是隐藏预热 WebView2 并常驻托盘；之后双击桌面快捷方式或再次运行 `boundlss.exe` 会直接唤醒该窗口，无需重新创建进程与 WebView2。
- **资源管理器重启自愈**：监听 `TaskbarCreated` 消息，Explorer 重启后自动重新挂载托盘图标。
- **退出路径**：仅托盘菜单“退出 boundlss”、安装/自检 `--smoke-test` 等显式退出路径会真正结束进程；启动失败时也会强制退出，避免程序躲在托盘里无法操作。
- **最小化优化**：最小化时隐藏 WebView 控制器、设置 `ICoreWebView2_19::MemoryUsageTargetLevel=LOW` 并 `TrySuspend`；恢复时 `Resume` 并恢复正常内存档位。仅最小化走挂起逻辑，隐藏到托盘不挂起，保证后台任务继续运行。
- **调试日志**：设置环境变量 `BOUNDLSS_RUST_DEBUG=1` 后，会在 `%TEMP%\boundlss-rust-debug.log` 记录 `tray add ok=True/False`、`hidden to tray`、`shown from tray`、`taskbar recreated, re-add tray icon` 等事件。

## 插件平台 2.0（清单 v2 / UI 插槽 / 生命周期）

boundlss 的插件系统参考 DeepSeek Harness / Cordis 的插件形态，但按 **“把能力插进工作台”** 的插槽思路重做：插件页顶部的「自己的插件工坊」总览、状态灯、能力芯片、按钮与表单全部使用背景调色器注入的 `--accent*` 变量，切换色盘实时联动；不照搬 DSH 的页面结构。

<p align="center">
  <img src="https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/plugin-flow.svg" alt="boundlss 插件子系统流程图" width="1020">
</p>

### 清单 v2：`capabilities` 与 `contributes`

插件目录使用 `plugin.json`（优先）或 `package.json`。清单 v2 示例：

```json
{
  "manifestVersion": 2,
  "id": "my-workspace-report",
  "name": "我的工作区报告",
  "version": "1.0.0",
  "description": "清单 v2 示例：声明能力与贡献点",
  "icon": "icon.svg",
  "entry": "index.js",
  "engines": { "boundlss": ">=1.2.0" },
  "capabilities": ["tools", "prompts", "hooks", "commands", "ui.slot", "storage"],
  "contributes": {
    "tools": ["workspace_report"],
    "prompts": ["workspace-report"],
    "hooks": ["tools/post-execute"],
    "commands": [{ "name": "report", "title": "工作区报告", "description": "把报告指令放入输入框", "icon": "fileText" }],
    "panels": [{ "id": "report-panel", "title": "工作区报告", "icon": "fileText", "mode": "readonly" }],
    "settings": [{ "id": "report-settings", "title": "工作区报告", "icon": "fileText", "mode": "interactive" }],
    "inputActions": [{ "id": "quick-report", "title": "工作区报告", "icon": "fileText", "mode": "interactive" }],
    "renderers": [{ "id": "report-card", "tool": "workspace_report", "mode": "interactive" }]
  }
}
```

| 能力（`capabilities`） | 允许的调用 |
| --- | --- |
| `tools` | `ctx.tools.register` 注册工具，并出现在 `contributes.tools` |
| `prompts` | `ctx.systemPrompt.section`，名称需在 `contributes.prompts` |
| `hooks` | `ctx.on('tools/post-execute' \| 'agent/pre-step')`，事件需在 `contributes.hooks` |
| `commands` | `ctx.commands.register` 注册 `/斜杠命令`，名称需在 `contributes.commands` |
| `ui.slot` | `ctx.ui.panel / settings / inputAction / renderer` 四类 UI 插槽 |
| `storage` | `ctx.storage.get / set / remove` 插件键值存储 |
| `fs.read` | `ctx.fs.readFile / readdir / exists / stat` 与 `node:fs` 垫片读操作 |
| `fs.write` | `ctx.fs.writeFile / appendFile / mkdir / unlink / rm / rename` 与 `node:fs` 垫片写操作 |
| `http.fetch` | `ctx.http.fetch` / `ctx.fetch`（仅 `https://`，经 `/api/proxy`） |
| `shell` | `ctx.shell.exec / run`（经 ToolHost `run_command` 与五档权限/自动审查链路） |

- **未声明就不能用**：运行时用 `CAPABILITY_DENIED: 插件 <id> 未声明能力 <name>，无法…` 拒绝；`contributes` 未声明的具体工具/命令/槽位抛 `CONTRIBUTE_DENIED`；只读插槽注册 `onAction` 抛 `SLOT_READONLY`；交互插槽缺少 `onAction/run` 抛 `SLOT_INTERACTIVE`。
- **未知能力**：`capabilities` 只接受上表 10 项；写入未知项在预检阶段报 `UNKNOWN_CAPABILITY` 并列出可用能力。`engines.boundlss` 不满足当前运行时 `1.5.0` 时报 `RUNTIME_UNSUPPORTED`。
- **旧版清单（兼容模式）**：没有 `manifestVersion: 2` 的旧版插件（含 DSH 兼容包）自动进入 `legacy-dsh` / `legacy-native` 兼容模式，按平台兼容能力集 `tools / prompts / hooks / storage / fs.read / fs.write / http.fetch` 授权，无需重写；但无法使用 UI 插槽、命令、结果渲染器和能力门控。

### UI 插槽：右侧面板、设置页、输入区动作、结果渲染器

| 插槽 | 注册 API（均需 `ui.slot` 能力 + `contributes` 声明） | 界面位置 | 视图模式 |
| --- | --- | --- | --- |
| 右侧面板 Tab | `ctx.ui.panel({ id, title, icon, mode, order, render(view), onAction(action, payload, view) })` | 会话右侧任务面板的插件标签页 | `readonly` / `interactive` |
| 设置页卡片 | `ctx.ui.settings({ ... })` | 设置 → 插件扩展 | `readonly` / `interactive` |
| 输入区动作 | `ctx.ui.inputAction({ id, title, icon, run(runCtx) })` | 首页与对话输入区工具栏 `.hero-tools` / `.chat-tools` | 交互动作（`runCtx.draft / workspace / session / setDraft / toast`） |
| 工具结果渲染器 | `ctx.ui.renderer({ id, tool, mode, render(view), onAction(...) })` | 对话里对应插件工具的 `tool` 结果卡片，可折叠查看原始 JSON | `interactive` / `readonly` |

- **视图对象 `view`**：`{ pluginId, slotId, id, mode, data, fields, value, toolName, setData(partial), setDraft(text), toast(message, type) }`；`renderer` 的原始工具返回值在 `view.value`，`onAction` 的 `payload` 为 `{ fields, data, value, pluginId, slotId, action }`。
- **交互约定**：插件 HTML 中用 `data-plugin-action="动作名"` 标记按钮，用 `data-plugin-field="字段名"` 标记输入框/复选框/下拉框；前端点击后收集字段并调用 `onAction`。`view.setData({...})` 合并保存并触发重新渲染，`sendMessage` 不可用但可通过 `view.setDraft` 写入输入框或调用工具。
- **只读 vs 交互**：`mode:"readonly"` 视图只渲染，运行时拒绝任何交互（`SLOT_READONLY`）；`mode:"interactive"` 必须提供 `onAction` 或 `run`。右侧面板可同时注册多个 Tab，按 `order` 排序。
- **坏插件隔离**：`apply` 抛错 → 插件状态 `error` 并清理其已注册项；某个插槽 `render` 抛错 → 该插槽显示「渲染失败：原因」错误卡，其余界面与其他插件不受影响；`onAction` 抛错 → toast 提示且不崩溃。

### 生命周期：安装、升级、回滚、禁用隔离

- **安装**：`POST /api/plugins/install { source, replace? }` → 预检 → 复制进临时目录 `.staging-<id>-<pid>`（最多 2400 文件 / 80 MB，跳过 `.git` 与符号链接）→ 原子重命名到 `<plugins>/<id>` → 前端激活并按清单/能力门控注册。未通过预检的插件不会被植入。
- **升级**：`POST /api/plugins/upgrade { source }`（新版本目录，清单 id 必须对应已安装插件）→ 先把当前版本备份到 `<plugins>/.history/<id>/<backupId>` → 替换目录 → 前端激活新版本。**激活失败自动调用 `/api/plugins/rollback` 恢复旧版本并提示回滚原因**，当前插件保持旧版本可用。
- **不兼容才提示的 AI 自动升级**：插件卡片不再无条件显示手动升级按钮；只有检测到版本/运行时约束不兼容、兼容扫描失败、预检阻断（缺能力/缺入口/非法清单等）或插件加载错误时，才显示「发送到工作区升级」。点击后调用 `POST /api/plugins/upgrade-workspace { id }` 把插件复制到 `<数据根>/plugin-upgrade-workspaces/<id>` 暂存工作区，自动创建「插件 AI 升级 · 插件名」工作区与会话（代码模式 + 工作区内修改权限）；已连接模型时立即发送升级提示词，由 AI 读取源码并写出修复后的原生清单 v2 插件；若尚未连接模型，则把升级任务放进工作区输入框，连接后发送即可。AI 本轮结束后前端自动复跑预检，通过且插件 ID 未变才调用升级接口备份并安装，激活失败仍自动回滚；预检失败保留旧版，可在同一会话继续让 AI 修正后重试。
- **回滚**：`POST /api/plugins/rollback { id, backupId? }`；不传 `backupId` 默认选最近备份。每次回滚前先备份当前版本并删除被恢复的那份记录，因此可以在历史版本之间反复来回回滚；没有历史备份时返回“没有可回滚的历史版本…”。插件卡片展示「回滚 (N)」按钮与历史版本列表。
- **禁用隔离**：停用/移除会按顺序清理插件定时器（`ctx.setTimeout / setInterval`）、`ctx.effect` 清理函数、工具注册、提示词段、钩子、命令、四类 UI 插槽与结果渲染器；重新启用会重新 `import()` 入口并恢复全部注册。停用插件不会影响其他插件与主界面。
- **配置热更新**：插件 `Config.toUI()` 生成表单字段，保存后写入 `pluginPrefs` 并热重载该插件；插件禁用后仍保留配置表单缓存，方便再次启用。

### 官方示例、插件模板与预检

插件页「官方示例与插件模板」一键植入（全部走完整预检、能力门控与安装流程）：

| 入口 | id | 演示内容 |
| --- | --- | --- |
| 文本工具（原生清单 v2 示例） | `boundlss-text-kit` | `capabilities: tools, prompts`；`text_inspect`、`timestamp_convert` 两个工具、提示词段与 `maxPreview` / `addPrompt` Config 表单，不依赖 DSH 垫片 |
| HTTPS 查询 | `boundlss-https-query` | `capabilities: tools, http.fetch, ui.slot, storage`；`https_query` 工具经 `ctx.http.fetch` 发 HTTPS GET；右侧交互面板与设置页交互卡片 |
| 工作区报告生成 | `boundlss-workspace-report` | `capabilities: tools, prompts, hooks, commands, ui.slot, storage`；`workspace_report` 工具、提示词段、`tools/post-execute` 钩子、`/report` 命令、右侧只读面板、设置页交互卡片、输入区动作、结果渲染器全套插槽 |
| 插件模板 | `boundlss-starter-plugin` | 一键生成 `plugin.json / index.js / icon.svg / README.md` 四文件骨架，默认声明 `tools, prompts, hooks, commands, ui.slot, storage` 与完整 `contributes`，可直接改造成自己的插件 |

- **预检接口**：`POST /api/plugins/preflight { source }` 返回插件元信息与嵌套 `preflight: { ok, installable, summary, missing[], problems[{ severity, code, title, missing, reason, fix }], errorCount, warningCount }`。`summary` 明确写出「缺什么：…；为什么不能装：…」，界面预检面板逐条展示「缺什么 / 为什么不能装 / 建议」以及错误/提示计数。
- **常见预检错误码**：`ENTRY_MISSING`（缺入口文件）、`UNKNOWN_CAPABILITY`（未知能力）、`MISSING_CAPABILITY`（声明了扩展点但缺对应能力）、`INVALID_CONTRIBUTES`（contributes 格式不合法）、`DUPLICATE_CONTRIBUTE`（重复声明）、`HOOK_UNSUPPORTED`（不支持的钩子事件）、`RUNTIME_UNSUPPORTED`（`engines.boundlss` 不满足）、`EMPTY_CONTRIBUTES`（仅提示，不阻止植入）。
- **预检即拦截**：`installable:false` 时前端在提交前直接报错并阻止 `/api/plugins/install` 请求；服务端安装接口也会二次预检拒绝，防止绕过界面。仅含 warning 的插件可以安装。
- **前端修复**：预检接口历史上返回“插件信息 + 嵌套 preflight”两层结构，前端已摊平合并 `installable / summary / problems / errorCount / warningCount`，因此错误计数、问题列表与安装拦截都真实生效。

### DSH / Cordis 兼容范围

- 支持 ESM 插件包与 `import` / `require` 静态扫描；相对依赖递归最多 60 个文件；`plugin.json` 优先于 `package.json`。
- 内置 8 个纯 JS 运行时垫片：`@deepseek-ai/dsh-tools`（`defineTool` / `toJsonSchema`）、`@deepseek-ai/schemastery`（`z.object/string/number/boolean/array/dict/any/union/const`、`.default/.description/.required/.min/.max/.role/.hidden`、`toUI()` / `resolve()`）、`node:fs`、`node:path`、`node:os`、`node:crypto`（sha1/sha256、randomUUID/randomBytes）、`node:url`、`node:perf_hooks`，并同时映射其裸模块名。
- **明确不支持**：`node:child_process`、CommonJS（`module.exports` / `exports.` / `.cjs`）、`@deepseek-ai/dsh-llm` 等 Node 专属模块。依赖它们的插件（如 `dsh-browser-headless`、`dsh-autopilot`、`dsh-wps`、`dsh-purge`、`dsh-aegis`）在卡片与扫描列表中标记为「不兼容 / 阻塞」并给出具体模块原因，可以先植入但不会启用，避免半加载状态。
- **扫描本机 DSH 插件**：只读扫描 `%USERPROFILE%\.dsh\plugins` 与 `%USERPROFILE%\.dsh\profiles\*\node_modules`（可用 `BOUNDLSS_DSH_HOME` 覆盖）；个人插件目录全部列出，profile 包只保留带 `dsh` / `cordis` / `engines.dsh` 标记或含 `cordis.patch.yml` / `dsh.yml` 的真正插件，自动过滤 `@openai/codex`、`@standard-schema/spec` 等依赖噪声；排除 `@deepseek-ai` 与 `boundlss*`。只读取清单与入口做预检，不修改 DSH 原文件。
- 本机扫描兼容预检通过：`dsh-think-zh`、`dsh-token-saver`（后者依赖的 `node:fs/os/path/crypto` 均在垫片与沙箱范围内，可继续在插件页启用验证）。

### 插件沙箱与权限边界

- 默认数据根目录 `%LOCALAPPDATA%\boundlss`（`BOUNDLSS_PLUGIN_DATA_DIR` 可整体覆盖）；插件安装目录 `<数据根>\plugins`，历史备份 `<数据根>\plugins\.history\<id>\`，沙箱根目录 `<数据根>\plugin-sandbox`，其中 `home` 作为 `os.homedir()`、`tmp` 作为 `os.tmpdir()`。
- `node:fs` 垫片与 `ctx.fs` 都通过 `/api/plugins/sandbox/fs` 操作沙箱内文件：`stat / readFile / writeFile / appendFile / mkdir / readdir / unlink / rm / rename / mkdtemp / realpath`，单文件上限 8 MB；只接受绝对路径、拒绝 `..`，并对最深已存在祖先做 canonicalize + 前缀校验 + 逐级 reparse point 检查，目录联接/符号链接越界会被拒绝；返回普通盘符路径（剥离 `\\?\` 前缀）。清单 v2 下 `node:fs` 与 `ctx.fs` 的读写还会先检查 `fs.read` / `fs.write`，未声明时抛 `CAPABILITY_DENIED` 而不再静默返回 `false`。
- `ctx.shell.exec` / `run` 需声明 `shell` 能力，并统一走 ToolHost `run_command`（受当前会话五档权限、自动审查与审计约束，不会绕过平台直接执行）。
- 植入校验：清单必须为合法 JSON 对象，复制前限制 2400 个文件 / 80 MB，先写临时目录再原子重命名；静态插件资源 `/plugins/<id>/<rel>` 防路径穿越、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。
- 插件工具与内置工具共享五档权限；`chat` 模式下不暴露也不执行插件工具；`autoReview` 必须由自动审查器复核放行；`fullAccess` 免审。豆包工作台版（`harness-lite-workbench`）不提供本地插件执行：插件页显示“仅桌面版支持”的提示，相关按钮禁用。

更完整的插件开发指南（清单 v2 字段、能力表、UI 插槽 API、生命周期、示例与模板、预检错误码）见 [docs/PLUGIN_GUIDE.md](docs/PLUGIN_GUIDE.md)。

## 学习与开发路线（学习版怎么读）

> 完整路线见 **[docs/LEARNING_PATH.md](docs/LEARNING_PATH.md)**：包含逐版本开发思路、源码地图、推荐阅读顺序、动手练习、自检清单与“从 0 复刻的 12 步开发路线”。这里给出速览。

**四个版本 = 四级台阶，旧版不是过期副本，而是完整教材：**

| 版本 | Release 状态 | 学习重点 | 建议阅读入口 |
| --- | --- | --- | --- |
| **v1.0.0** | 🎓 最老学习版 | Rust 原生桌面壳 + WebView2 + 内嵌前端 + 本地 HTTP + HTTPS-only 代理 + 单文件自解压安装器 | `desktop.rs`、`webview.rs`、`server.rs`、`proxy.rs`、`sfx.rs` |
| **v1.1.0** | 🎓 学习版 | ToolHost 六段执行链路、五档权限 + 自动审查 + 审计、JobCenter / EventBus / SSE、运行中心 | `tools.rs`、`policy.rs`、`jobs.rs`、`events.rs`、`audit.rs`、`run-center.js` |
| **v1.2.0** | 🎓 学习版 | 插件平台 2.0（清单 v2 / 能力与贡献点门控 / UI 插槽 / 生命周期）、MCP 双向桥、工作区检查点回滚、OpenAPI 3.1 | `plugins.rs`、`mcp.rs`、`checkpoints.rs`、`openapi.rs`、`plugins.js` |
| **v1.5.0** | 🚀 当前最新版 | DSH 0.4 旧插件兼容桥（版本豁免/兼容更新）、长期记忆冻结快照、本地会话检索、Plan Canvas 批注与 verdict、分层 cron 预检、技能库体检归档恢复、评测比较与激活回滚、可选本地能力包（MinerU / whisper.cpp / solver / 文风统计 / 每日简报 + `http_fetch`） | `rust/src/dsh.rs`、`rust/src/knowledge.rs`、`rust/src/eval.rs`、`rust/src/capabilities.rs`、`src/knowledge.js`、`src/permissions.js`、`test/v15.test.mjs` |
| **v1.4.0** | 🎓 学习版（并入 v1.5） | 本地知识层：长期记忆快照、会话检索、Plan Canvas、cron 触发器、技能归档 ledger 与评测审计 | `rust/src/knowledge.rs`、`rust/src/eval.rs`、`src/knowledge.js` |
| **v1.3.0** | 🎓 学习版 | 真 `SKILL.md` 技能通道、预检/信任边界、统一错误封套与 doctor、证据式写入门禁、离线 Apple HIG/modern-web/demolab/ECC 知识包、单个 `skill` 技能中枢插件（自动路由自动调用）、技能管理并入技能中枢卡片 | `skills.rs`、`packs.rs`、`design.rs`、`src/evidence-gate.js`、`src/agent.js`、`src/ui.js` |
| **v1.2.1** | 🎓 学习版 | 底层框架化（`framework.rs` 3.1）、四大原生能力、多语言运行时 `polyglot.rs`、插件转换器核心服务化、设置中心归位、体验精修（多会话后台并发 / 工作区图片多模态 / 主题化回到底部） | `framework.rs`、`polyglot.rs`、`converter.rs`、`server.rs`、`state.js`、`agent.js`、`api.js`、`events.js`、`ui.js`、`styles.css` |

**推荐阅读顺序**：先跑通当前版构建与 106 项测试（10 个测试文件）→ 亲手用一遍插件页技能中枢 `skill(action="auto")`、技能管理卡片、`/apple-design`、`skill(action="doctor")`、设计 lint 与证据写入门禁，再到首页/对话左下角 `+` 选择「计划」或「目标」体验运行时绑定、内嵌计划卡片与解绑 chip，以及后台长期记忆冻结快照、Plan Canvas 批注回推、cron 预检与能力包状态 → 再按五档权限、运行中心、设置里的 MCP 与归档、`polyglot` 分析一个 Python/Java 项目、工作区图片上传与多会话后台生成 → 按 v1.0.0 → v1.1.0 → v1.2.0 → v1.2.1 → v1.3.0 → v1.4.0 → v1.5.0 看每个阶段解决了什么工程问题 → 对照源码地图与练习自测。

**开发思路主线**：

1. **先立契约再填功能**：统一 `ToolDescriptor`、六段链路、标准封套、OpenAPI、版本字段，让模型、前端、权限、审计共享同一份元数据。
2. **权限边界放在 Rust 侧**：前端只做体验提示与确认，后端 `policy.rs` 与本地头/同源校验才是最终裁决；`autoReview` 的 `reviewed:true` 由后端强制校验。
3. **可回滚是强一致承诺**：检查点超过 600 文件 / 32 MB 宁可标记不完整并拒绝回滚，也不恢复一半。
4. **平台基础设施下沉底层，第三方扩展走插件**：浏览器 / 电脑 / 诊断 / 多语言 / 转换器进入 Rust 核心框架，插件平台专注第三方业务工具、提示词与 UI 扩展。
5. **信息架构按用户心智归位**：连接配置（MCP）与数据管理（归档）放「设置」，扩展放「插件页」，任务与执行证据放「运行中心」。
6. **测试即契约**：10 个测试文件、106 个测试点覆盖权限矩阵、真实 Edge headless、电脑操作、诊断基线、多语言运行时、MCP、检查点、插件生命周期、真技能通道与离线知识包、统一技能中枢、证据式写入门禁、长期记忆/Plan Canvas/cron/评测审计、DSH 兼容 RPC、可选本地能力包、工作区图片多模态与回退、多会话后台并发、「+ → 计划/目标」运行时绑定与 UI 集成；改完 Rust/前端/README 必须重建桌面版与 SFX 保证字节一致。

**学习版 Release 入口**：[v1.2.0 学习版](https://github.com/289000bithubewwe/boundless/releases/tag/v1.2.0) · [v1.1.0 学习版](https://github.com/289000bithubewwe/boundless/releases/tag/v1.1.0) · [v1.0.0 最老学习版](https://github.com/289000bithubewwe/boundless/releases/tag/v1.0.0) · [learning-edition 源码分支](https://github.com/289000bithubewwe/boundless/tree/learning-edition)

## 架构总览

<p align="center">
  <img src="https://gcore.jsdelivr.net/gh/289000bithubewwe/boundless@main/docs/assets/architecture.svg" alt="boundlss 架构总览图" width="1020">
</p>

**一套界面，两种封装**：`build-src/src/` 下的前端源码同时构建为桌面版（`build-src/desktop/web/app.js`，内嵌进 `boundlss.exe`）与豆包工作台版（`harness-lite-workbench/`，运行在宿主沙箱中）。桌面版是核心交付形态：

- **Win32 桌面壳 `desktop.rs`**：无边框主窗口、`WM_NCCALCSIZE` / `WM_NCHITTEST`、DWM 白色标题栏与无边框客户区、窗口状态消息桥、系统托盘与后台运行（任务数提示 + 完成气泡）、单实例互斥量、WebView2 初始化调度、`--smoke-test` / `--server-only` / `--port` 自检参数。
- **工具内核（v1.1）**：`tools.rs`（ToolHost 注册表、22 个原生描述符、外部工具 `track` 生命周期、固定执行流水线与统一结果封套）、`policy.rs`（PermissionBroker 五档权限判定）、`jobs.rs`（JobCenter 任务状态/日志/进度/产物/取消/审批/指标）、`events.rs`（EventBus 环形队列与 SSE）、`audit.rs`（JSONL 审计写入/读取/导出）；**Rust 核心框架 3.1** 由 `framework.rs` 统一声明，`browser.rs` 驱动系统 Edge / Chrome headless，`computer.rs` 以 Win32 API 操作桌面窗口，`diagnose.rs` 采集故障基线与复验指纹，`polyglot.rs` 提供多语言运行时探测、项目分析、受控运行与排障；**本地知识层** 由 `knowledge.rs`（记忆/会话检索/计划画布/cron/技能体检归档）、`eval.rs`（SHA-256 指纹与 append-only 评测审计）、`dsh.rs`（DSH 0.4 兼容 RPC）与 `capabilities.rs`（文档转换/语音/求解器/文风/每日简报与受控 `http_fetch`）组成。
- **WebView2 宿主 `webview.rs`**：手写最小 COM FFI 加载系统 WebView2 Runtime，创建环境与控制器，设置 1:1 选项（状态栏关、DevTools 关、默认右键菜单开、缩放控件关、内置错误页关、浏览器快捷键关），支持 `ContextMenuRequested` 菜单裁剪、WebMessage 通信、`TrySuspend` 与内存档位。
- **本地 HTTP 服务 `server.rs`**：仅绑定 `127.0.0.1:47913`（占用时尝试 `47914–47920`），通过 `include_bytes!` 提供内嵌前端资源、`/api/health`、`/api/proxy`、五档权限文件接口 `/api/fs/*`、PowerShell 执行 `/api/exec`（均经 `legacy_execute` 进入 ToolHost）、插件接口 `/api/plugins/*`、`/plugin-runtime/<shim>.js` 垫片，以及 v1.1 工具内核接口 `/api/tools/*`、`/api/jobs/*`、`/api/events` SSE、`/api/events/poll`、`/api/audit/*`。
- **HTTPS 代理 `proxy.rs`**：WinHTTP 仅允许 `https://`，读取系统 WinINET/WinHTTP 代理（含 VPN），白名单转发请求头、4 MB 请求体上限、30 秒超时、流式写回（SSE 不聚合），不关闭 TLS 证书校验。
- **插件平台 `plugins.rs`**：清单 v2 解析与 `capabilities` / `contributes` 校验、预检接口、安装/升级/回滚与 `.history` 备份、3 个官方示例与模板生成、DSH 扫描、沙箱文件 API 与 8 个兼容垫片静态资源；**核心插件转换服务 `converter.rs`** 已迁入底层架构（格式识别、CJS→ESM 改写、本地垫片生成、清单推断、预检计划与转换植入），只通过 `/api/framework/convert/*` 暴露，插件安装/扫描内部自动调用；`polyglot.rs` 为原生多语言运行时与排障内核。
- **自解压安装器 `sfx.rs`**：独立二进制 `boundlss-self-extract.exe`，原生 GDI 绘制安装界面，读取内嵌 BLSF 归档并解压到目标目录，创建快捷方式并可选启动。
- **共享底层 `win.rs` / `json.rs` / `lib.rs`**：手写 Win32、GDI、COM、ShellLink、WinHTTP FFI 与 JSON 解析/序列化；无第三方 Rust crate，零网络依赖离线构建。

线程与生命周期要点：主线程负责 Win32 消息循环与 WebView2 COM 对象；HTTP 服务运行在独立线程，代理请求由服务线程处理；退出时先移除托盘图标，再 `Controller.Close` 并按引用计数释放 controller/core/env，实测 1–3 秒内无残留 `msedgewebview2.exe`。

更深入的数据流、线程模型、启动优化与 BLSF 格式见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 1:1 对照与 Rust 重写修复的 Bug

### 启动与后台运行优化（Rust 版实测）

| 指标 / 优化点 | C# WinForms 旧版 | Rust x64 新版 |
| --- | --- | --- |
| `--smoke-test` 页面就绪脚本耗时 | 约 6015 ms | **约 3.2–3.8 s（最快 3235 ms，比 C# 基线快约 42%）** |
| 端到端进程 wall time（冷/热，含 WebView2 收尾） | 约 8001 ms | 约 6.2–7.2 s |
| WebView2 环境启动时刻 | 首窗显示与 DWM 初始化之后 | **WM_CREATE 后约 2 ms 即发起**，与首帧绘制并行 |
| WebView2 控制器就绪时刻 | 约 1.65 s | **约 1.29 s** |
| 进程与分发体积 | 5 个文件约 1.3 MB（.NET 托管 DLL + loader + exe） | **3 个文件约 1.8 MB**（单 exe 约 1.55 MB + x64 loader + README） |
| 后台最小化 | 隐藏控制器并 `TrySuspend` | 隐藏控制器 + **`ICoreWebView2_19::MemoryUsageTargetLevel=LOW`** + `TrySuspend`；恢复时 `Resume` + 恢复正常内存档位 |
| 关闭窗口后台运行 | 直接退出 | **隐藏到系统托盘继续运行**：关闭按钮 / `Alt+F4` 仅隐藏窗口，WebView2 与本地服务保持活跃；托盘右键菜单“打开 boundlss / 退出 boundlss”，再次双击快捷方式唤醒已有实例 |
| 句柄/对象复用 | 每次挂起新建回调 | 复用同一个 `TrySuspendCompletedHandler`，退出时释放 |
| 退出清理 | 释放控制器/核心/环境 | 先 `Controller.Close` 再按引用计数释放 controller/core/env，退出后无残留 `msedgewebview2.exe` |

其他编译优化：`opt-level=2`、`lto=true`、`codegen-units=1`、`panic=abort`、`strip=true`；桌面程序不链接 `std` 动态库（MSVC 静态 CRT，无 VC++ Redistributable 运行库 DLL 依赖）；WebView2 宿主与 GDI 安装器均为手写最小 FFI，无第三方 crate。

### 1:1 对照结论（C# WinForms → Rust x64）

| 模块 | 对照 / 验证结果 |
| --- | --- |
| 白色 UI / 自定义标题栏 / 无系统蓝框 / 圆角 | 保留 DWM `DWMWA_BORDER_COLOR=NONE`、白色标题栏、`WM_NCCALCSIZE` 无边框客户区、`WM_NCHITTEST` 6px 缩放边、圆角与新会话/五档权限/色盘/主题/右键菜单全部前端逻辑；实机截图核对通过 |
| WebView2 宿主 | 动态加载 `WebView2Loader.dll`；设置项 1:1（状态栏关、DevTools 关、默认右键菜单开、缩放控件关、内置错误页关、浏览器快捷键关、非客户区支持开）；导航白名单仅 `http://127.0.0.1:<port>`，其余外开；新窗口拦截外开；`window-control` / `window-resize` / `window-drag` / `window-ready` / `pick-folder` 消息桥全部对齐 |
| 原生右键菜单 | `ContextMenuRequested` 过滤：可编辑区仅保留剪切/复制/粘贴，消息气泡仅保留复制；无可用项时 `Handled=true` 隐藏菜单；中英文标签均识别 |
| 单实例与托盘唤醒 | `Local\boundlss.desktop.v1` 互斥量；重复启动 15 ms 内退出 0，若已有实例隐藏在托盘则发送 `WM_SHOW_FROM_TRAY` 唤醒并置前（实测） |
| 系统托盘后台 | `Shell_NotifyIconW` 注册 16px 图标（提示 `boundlss · 后台运行中`），原生 `TrackPopupMenu` 菜单“打开 boundlss / 退出 boundlss”；关闭窗口走 `hide_to_tray`（隐藏窗口 + 隐藏 controller，不挂起）；退出走 `quitting` 标记 + 移除托盘 + 正常释放 WebView2；实测关闭后进程存活、服务健康、二次启动唤醒、托盘退出干净 |
| 本地 HTTP 服务 | 仅 `127.0.0.1`；`/`、`/index.html`、`/app.js`、`/app.css`、`/favicon.ico`、`/api/health`、`/api/proxy`、`/api/fs/*`、`/api/exec` 全部对齐；方法校验 405 / `Allow`、未知路径 404、4 MB 请求体上限 413、安全响应头 `nosniff` / `no-referrer` |
| 五档权限本地桥 | `chat` 仅对话；`readOnly` 仅查看/搜索；`workspaceWrite` 限工作区并可写/改/删；`fullAccess` 全盘（系统保护路径仍拒绝）；`autoReview` 自动审查路径；全部要求 POST + `X-Boundlss-Local: 1` + 同源 `Origin` 校验；路径穿越、绝对路径越界、目录联接/符号链接逃逸全部拒绝；`edit` 要求唯一匹配或 `replaceAll`；`delete` 目录要求 `recursive` |
| PowerShell 执行 | 仅 `fullAccess` / `autoReview` 允许；`CreateNoWindow` 隐藏窗口；`-EncodedCommand` 传输 Unicode 命令；stdout/stderr 双线程排空防死锁；超时杀进程树；UTF-8 输出兼容 |
| HTTPS 代理 | WinHTTP 仅接受 `https://`；读取系统（WinINET，含 VPN）代理设置并支持 `ProxyServer` 命名/自动代理；只转发 `Authorization` / `Content-Type` / `Accept` / `HTTP-Referer` / `X-Title`；TLS 证书校验不关闭；30 秒连接/首包超时；响应流式写回；上游失败返回 502/504 JSON；已实测经本机 VPN 代理访问 GitHub API 成功 |
| 自解压安装器 | 配色（暖白 Canvas / 墨色 Ink / 红色主按钮 / 蓝色圆点）、Segoe UI + 微软雅黑字体、标题栏拖动/最小化/关闭、文件夹选择、桌面快捷方式、运行勾选、三阶段切换、进度条、DPI 缩放全部按 C# 版 1:1 重写为 GDI 绘制；布局设计升级：品牌下新增“本地智能工作台 · 安装程序”副标题，主按钮放大为 148×44 胶囊并重新校准纵向居中留白；实机截图核对通过 |

### Rust 重写过程中发现并修复的 Bug

1. **WebView2 `ICoreWebView2Settings` vtable 索引错位**：初版把 base 接口成对 propget/propput 的 put 索引写成 9/11/13/17/19，首次 smoke 在 `apply_settings` 阶段 `0xC0000005` 崩溃；按 IDL 核对改为 10/12/14/18/20，Settings3 put 24、Settings9 put 38。
2. **COM 回调借用指针未 AddRef**：环境创建完成回调中的 `env` 与控制器完成回调中的 `controller` 是 borrowed 参数，回调返回后被释放导致窗口闪现崩溃；补 `AddRef` 并在关闭时配对 `Release`。
3. **`parse_https_url` 非 ASCII 字节边界切片 panic**：改用字节级 `eq_ignore_ascii_case` 比较，避免恶意/中文 URL 使服务线程崩溃。
4. **最小化反复创建 `TrySuspendCompletedHandler`**：每次最小化都会新建常驻回调对象，改为 `AppState` 缓存复用并在退出时释放。
5. **启动阶段串行阻塞**：窗口带 `WS_VISIBLE` 创建使 `CreateWindowExW` 阻塞约 565 ms 才进入 WebView2 初始化；改为隐藏创建 → 立即发起 WebView2 环境创建 → 再执行 DWM 白框设置与 `ShowWindow`，环境初始化与首帧并行，控制器就绪提前约 350–600 ms。
6. **`Content-Length` 解析溢出**：原 `parse::<i32>()` 对超大值回落为 0；改为 `i64` 解析后与 4 MB 上限比较，正确返回 413。
7. **安装器根目录校验遗漏 UNC 根**：补充 `Path::parent().is_none()` 判断，防止直接安装到 `\\server\share` 根。
8. **托盘退出路径**：托盘菜单改用 `WM_COMMAND` 统一分发“打开/退出”，`quitting` 标记保证关闭 WebView 与移除托盘图标顺序正确，避免后台残留进程。

### v1.1 工具内核发现并修复的 Bug

1. **权限错误码误判**：`policy::error_code` 原本把所有含“工作区”的错误都映射为 `WORKSPACE_SCOPE_DENIED`，导致“工作区内修改/完全权限”的层级拒绝返回码错误；改为只匹配真正的范围错误短语，层级拒绝回退为 `PERMISSION_DENIED`。
2. **任务进度语义不一致**：前端与 `track` API 使用 0–100 百分比，Rust `set_progress` 却夹在 0.0–1.0 且成功时写成 `1.0`；统一为 `0.0..=100.0`，成功设为 `100.0`，前端同时兼容数字与 `{percent}`。
3. **任务卡摘要不更新**：`jobs::finish` 只写 `resultSummary`，运行中心优先显示初始参数摘要“（无参数）”；现在 `finish` 用最终摘要覆盖 `summary` 与 `result_summary`，卡片直接显示“回显完成 / 退出码 0”等结果。
4. **命令取消过慢（约 1 秒）**：原来依赖 `taskkill.exe` 终止进程树约需 800 ms；改为 Win32 **Job Object**（`KILL_ON_JOB_CLOSE`）托管 PowerShell 进程树，取消或超时直接 `TerminateJobObject`，API 约 16 ms 返回、执行器 10 ms 轮询感知，失败时回退 `child.kill()` + `taskkill`。
5. **SSE 重连重复回放**：浏览器 EventSource 重连沿用原 URL 中的 `since=0`，导致每 20 秒重连重放整段 600 条事件；现在优先使用 `Last-Event-ID` 请求头，并补充重连回归测试。
6. **审批状态英文显示与语义**：运行中心审批状态原本直接显示 `pending/approved/denied`；现统一中文映射“待审批 / 已批准 / 已拒绝 / 无需审核 / 已复核 / 审核失败 / 未复核”，并区分「人工审批」「自动审查」「完全权限：无需审核」。
7. **编译告警清理**：清理 `request_cancel` 未读取变量、`JobCenter::center` 可见性与未使用的 `job_error`，最终 release 构建无警告。

## 目录结构

```text
boundlss/
├─ boundlss-self-extract.exe           预编译单文件自解压安装包（与 Release 资产同步）
├─ boundlss-desktop/                   免安装绿色目录（boundlss.exe + WebView2Loader.dll + README.md）
├─ build-src/                          全部源码与构建脚本
│  ├─ src/                             双端共享前端源码（状态、API、GitHub、子智能体、UI、事件、插件运行时、运行中心 run-center.js）
│  ├─ styles.css                       白色 UI 样式（含色盘背景、五档权限、黑色图标、运行中心 .rc-* 样式）
│  ├─ build.mjs                        esbuild 构建（桌面版 + 豆包工作台版）
│  ├─ build-env.ps1                    自动查找 Rust / MSVC / Windows SDK 的共享构建环境脚本
│  ├─ run-ps.mjs                       npm 脚本的跨环境 PowerShell 启动器（自动选择 pwsh / powershell）
│  ├─ build-desktop.ps1                cargo release 构建 + rc 资源 + 组装 boundlss-desktop
│  ├─ build-self-extract.ps1           生成 BLSF payload + cargo 构建 SFX + 复制到桌面
│  ├─ pack-sfx.mjs                     打包 boundlss-desktop → sfx_payload.bin（BLSF）
│  ├─ make-icon.ps1                    从原始图裁切并生成 1536 母版 / icon.png / app.ico
│  ├─ rust/                            Rust 工程（无第三方 crate）
│  │  ├─ Cargo.toml                    version 1.5.0；release: opt-level=2 + LTO + codegen-units=1 + panic=abort + strip
│  │  ├─ build.rs                      链接 app.res（图标 + manifest）
│  │  ├─ app.rc                        原生资源定义（使用相对路径）
│  │  └─ src/
│  │     ├─ lib.rs                     模块导出与版本号（1.5.0）
│  │     ├─ win.rs                     Win32 / GDI / COM / ShellLink / WinHTTP / Job Object 手写 FFI
│  │     ├─ json.rs                    手写 JSON 解析/序列化
│  │     ├─ tools.rs                   v1.1 ToolHost：工具描述符、注册表、外部工具跟踪、执行链路与结果封套
│  │     ├─ policy.rs                  v1.1 PermissionBroker：五档权限 × 工具来源/类别判定
│  │     ├─ jobs.rs                    v1.1 JobCenter：任务状态、日志、进度、产物、审批、取消、指标
│  │     ├─ events.rs                  v1.1 EventBus：环形事件队列、序号与 SSE 数据源
│  │     ├─ audit.rs                   v1.1 JSONL 审计：追加、计数、tail、导出
│  │     ├─ browser.rs                 内置 Rust 原生无头浏览器：系统 Edge / Chrome headless + 最小 CDP WebSocket 驱动
│  │     ├─ computer.rs                原生电脑操作：Win32 窗口/控件树枚举、归一化坐标、PrintWindow PNG 截图、SendInput 键鼠
│  │     ├─ diagnose.rs                诊断与修复基线：git 状态 + PowerShell 复现命令 + FNV-1a 指纹 + JSON 证据
│  │     ├─ polyglot.rs                多语言运行时与排障：26 项工具链探测、10 种语言项目分析、受控运行、跨语言报错分类与修复建议
│  │     ├─ converter.rs               核心插件转换服务：格式识别、CJS→ESM 改写、垫片补齐、清单生成与预检植入
│  │     ├─ framework.rs               核心框架元数据：四项底层能力与 coreServices、动作/只读动作、提示词与 health 摘要
│  │     ├─ mcp.rs                     MCP 双向桥：stdio 客户端（握手/工具发现/调用）+ 本地 JSON-RPC 2.0 服务端
│  │     ├─ checkpoints.rs             工作区文件变更检查点：快照、上限保护与一键回滚
│  │     ├─ openapi.rs                 OpenAPI 3.1 文档与 x-boundlss 能力扩展
│  │     ├─ plugins.rs                 插件平台 2.0 后端（清单 v2、能力/贡献点、预检、示例与模板、升级回滚、沙箱、旧版兼容）
│  │     ├─ server.rs                  本地 HTTP 服务、静态资源、插件接口、工具内核 API、SSE、文件沙箱、PowerShell 执行
│  │     ├─ proxy.rs                   WinHTTP HTTPS-only 流式代理
│  │     ├─ webview.rs                 手写 WebView2 COM 宿主、事件、右键菜单过滤、内存/挂起
│  │     ├─ desktop.rs                 Win32 主窗口、消息循环、WebMessage 桥、托盘任务数/气泡、单实例、smoke
│  │     ├─ sfx.rs                     原生 GDI 安装器 + BLSF 解压 + 快捷方式 + 启动
│  │     └─ bin/                       桌面主程序与自解压安装器入口
│  ├─ plugin-runtime/                  8 个 Node / DSH 兼容垫片（dsh-tools、schemastery、node:fs/path/os/crypto/url/perf_hooks）
│  ├─ desktop/
│  │  ├─ app.manifest                  DPI / 长路径 / asInvoker 清单
│  │  ├─ app.ico                       多尺寸应用图标（16–256）
│  │  ├─ icon-source.png               无水印原始图标素材（供 make-icon.ps1 重裁）
│  │  ├─ web/                          构建后的内嵌前端产物（index.html / app.js / app.css）
│  │  └─ vendor/webview2/              仅保留运行所需的 x64 WebView2Loader.dll、许可证与 nuspec 元数据
│  └─ test/                            core / ui-local / ui-workbench / desktop / static / plugins / kernel / v12 自动化测试
├─ harness-lite-workbench/             同源构建的豆包工作台工程源码
├─ docs/
│  ├─ LEARNING_PATH.md                 学习与开发路线：四版阶梯、源码地图、开发思路、练习与 12 步复刻路线
│  ├─ ARCHITECTURE.md                  架构、线程、启动优化、工具内核、BLSF 打包格式
│  ├─ PLUGIN_GUIDE.md                  插件开发指南与示例
│  ├─ BUILD_AND_TEST.md                构建环境、脚本、测试矩阵与发布流程
│  └─ assets/                          README 截图（含运行中心与审计）、SVG 架构图、插件流程图、Logo
├─ README.md
├─ LICENSE                             MIT
├─ THIRD_PARTY_NOTICES.md              第三方组件与许可说明
└─ CONTRIBUTING.md                     贡献指南
```

> `build-src/desktop/vendor/webview2/` 在仓库中只保留运行 `build-desktop.ps1` 所需的 `runtimes/win-x64/native/WebView2Loader.dll`、`LICENSE.txt`、`NOTICE.txt` 与 `Microsoft.Web.WebView2.nuspec`（版本 1.0.4402.50）。如需完整 WebView2 SDK 头文件/IDL/静态库，请从 NuGet 下载同名包；源码不包含本机构建缓存（`node_modules/`、`rust/target/`、生成的 `app.res` 与 `sfx_payload.bin`）。

## 数据、隐私与安全边界

- **完全本地**：无 CDN、无远程字体、无遥测、无云端账号。前端静态资源直接编译进 `boundlss.exe`，不依赖磁盘网页文件，进程内无 Node/cmd 常驻子进程（仅 `/api/exec` 或 ToolHost `run_command` 在 `fullAccess` / `autoReview` 下按请求启动 PowerShell，并由 Job Object 托管进程树；内置无头浏览器在首次调用 `browser` 时按请求启动系统 Edge / Chrome headless，同样由 Job Object 托管，空闲 5 分钟自动回收）。
- **系统要求补充**：无头浏览器插件需要系统已安装 Microsoft Edge 或 Google Chrome（Windows 10/11 通常自带 Edge）；未安装时返回 `BROWSER_UNAVAILABLE` 提示，不影响其他功能。
- **本地服务只监听 `127.0.0.1`**：静态资源白名单（`/`、`/index.html`、`/app.js`、`/app.css`、`/favicon.ico`），其他路径 404；不提供目录浏览。
- **本地操作守卫**：`/api/fs/*`、`/api/exec`、`/api/plugins/*` 与 v1.1 的 `/api/tools/*`、`/api/jobs/*`、`/api/events/poll`、`/api/audit/*` 必须携带 `X-Boundlss-Local: 1`，带 `Origin` 时仅允许 `http://127.0.0.1:<port>` / `http://localhost:<port>`；`/api/events` SSE 为只读事件流（EventSource 无法附加自定义头），仅允许本地同源或无 Origin 请求；非本机页面无法调用本地文件、插件或命令接口。
- **工具核安全边界（v1.1）**：所有原生/外部工具先经过参数校验与 PermissionBroker 权限判定；`autoReview` 权限必须由自动审查器复核并携带 `reviewed:true` 才能执行（后端强制，缺失返回 `AUTO_REVIEW_REQUIRED`）；自动审查拒绝/失败同样生成失败任务并写审计；`fullAccess` 属于用户显式授权，任务标记「完全权限：无需审核」；人工审批任务在批准前不执行；`open_artifact` 只接受该任务记录中的产物路径，拒绝任意路径打开；`run_command` 通过 Job Object 托管并在取消/超时后终止整棵进程树。
- **内置无头浏览器边界**：只复用本机系统安装的 Edge / Chrome，无内置浏览器引擎与额外运行时；使用一次性临时 profile（`%LOCALAPPDATA%\boundlss\browser\run-<pid>-<seq>`），不读取用户日常浏览器配置与登录状态；`Page.setDownloadBehavior=deny` 禁止下载；对话框自动关闭；浏览器进程挂到 `KILL_ON_JOB_CLOSE` Job Object，boundlss 退出即清理；空闲 5 分钟自动回收；截图只写入 `%LOCALAPPDATA%\boundlss\browser\shots\` 并受任务产物校验约束；动作权限由 PermissionBroker 按只读/写类分层裁决，且全部调用进入审计。
- **插件平台 2.0 边界**：清单 v2 插件必须在 `capabilities` 声明能力、在 `contributes` 声明每个工具/提示词/钩子/命令/槽位/渲染器，运行时逐一校验（`CAPABILITY_DENIED` / `CONTRIBUTE_DENIED`）；`node:fs` 与 `ctx.fs` 受 `fs.read / fs.write` 门控；`ctx.shell` 走 ToolHost 五档权限与自动审查；预检在安装/升级前拦截未知能力、缺失能力、非法贡献点与不满足的运行时版本；升级/回滚只在 `<plugins>/.history/<id>/` 内保留历史副本，不执行外部下载。插件代码仍在前端页面上下文中运行，因此只应植入可信来源的插件。
- **审计日志（v1.1+）**：每次工具执行结束都会追加写入 `%LOCALAPPDATA%\boundlss\audit\tool-audit.jsonl`（含拒绝、失败、取消与旧接口调用），只记录参数摘要与结果摘要，不保存 API Key 或完整文件内容；可在运行中心查看并导出 JSONL。
- **内置 HTTPS 代理**：`GET/POST/OPTIONS /api/proxy?target=<url>` 仅接受 `https://`；只转发白名单请求头；请求体上限 4 MB；连接/首包超时 30 秒；流式写回（SSE 不聚合）；不记录请求体与 Key；使用系统 WinHTTP/WinINET 代理设置（开启 VPN 可用），不跳过证书校验。
- **文件沙箱**：工作区模式做词法路径归并 + 大小写无关前缀校验 + 逐级 reparse point 检查；拒绝 `..`、绝对路径越界、工作区根目录删除、Windows/Program Files 等系统受保护路径删除。
- **默认密钥保护**：API Key / GitHub Token 默认不写入导出备份；“在本机记住”关闭后立即从保存快照移除。
- **外部链接**：点击 GitHub 等外链时由桌面壳校验 `http/https` 后交给系统默认浏览器打开；应用内导航只允许当前 `127.0.0.1` 地址。
- **本仓库脱敏**：源码、构建脚本与 README 不包含个人路径、API Key、Token 或私人会话；截图中的本机路径已做脱敏处理。
- **适用范围**：单用户本机工具，不是多用户服务器；不要将本地服务暴露到公网。

## 本地服务接口（进程内）

| 路径 | 说明 |
| --- | --- |
| `GET /`、`GET /index.html` | 返回内嵌工作台页面 |
| `GET /app.js`、`GET /app.css` | 返回内嵌脚本与样式 |
| `GET /favicon.ico` | 204 空响应 |
| `GET /api/health` | `{ ok: true, app: "boundlss", edition: "无界", version: "1.5.0", proxy: "https-only", toolHost: "v2", time, capabilities, endpoints, permissionModes, toolSources }`（无需本机头） |
| `GET /api/openapi.json` | OpenAPI 3.1.0 文档（全部主要 `/api/*` 路径、`LocalMarker` 安全方案、`x-boundlss` 扩展；无需本机头） |
| `GET /api/perf/report` | 热核与启动报告：启动阶段时间线、64B 信箱状态、热核处理器数量、共享内存唤醒计数与最近一次微基准结果（需本地头） |
| `POST /api/perf/bench` | 热核与信箱微基准：可选 `{iterations, warmup}`（iterations 1000–200000），返回 TSC/QPC 采样 p50/p95/p99/p999、计时开销与目标达标标记（需本地头） |
| `GET /api/framework` | 核心框架元数据：`engine:"boundlss-core-rust"`、`version:"3.1"`、四项能力（`browser-operator / computer-operator / coding-diagnose-fix / polyglot-runtime`）的工具、设置槽、模块、动作、只读动作、摘要与内置方法论提示词，以及 `coreServices`（`plugin-converter`）（需本地头） |
| `POST /api/framework/convert/analyze`、`/api/framework/convert/run` | 核心插件转换服务：分析转换计划 / 转换并预检植入（需本地头）；旧 `/api/plugins/convert/*` 已移除 |
| `GET /api/tools/catalog` | 工具目录：版本、`pipeline` 六段链路、22 个原生工具描述符（v1.3 统一 `skill` 技能中枢、v1.4 知识层工具 `memory / session_search / plan_canvas / cron / document_convert / solver / writing_voice_stats`、v1.5 的 `http_fetch / transcribe_audio / daily_brief`）、`framework` 能力快照、外部工具、五档权限能力与工具来源（需本地头） |
| `GET/POST /api/memory/*`、`/api/plans/*`、`/api/cron/*`、`/api/eval/*`、`/api/capabilities/status` | v1.4/v1.5 本地知识层与可选能力包：记忆列表/写入/审核/归档/冻结快照、本地会话同步与检索、技能体检/归档/恢复/ledger、计划画布 CRUD/批注/verdict/pending/archive、cron 预检/创建/更新/删除/run-now/claim/result、评测指纹/记录/比较/激活/证据/列表、能力包状态（需本地头） |
| `POST /api/plugins/dsh/rpc`（及 `/api/plugins/dsh/list`） | DSH 0.4 旧插件兼容桥：`listBundles / listVersionExemptions / setVersionExemption / listVersions / updateBundle`，返回 `{ ok, value }` 或 `{ ok:false, error:{ code, message } }`（需本地头与同源 POST） |
| `POST /api/tools/execute` | 通过 ToolHost 固定链路执行原生工具；`mode`、`workspaceRoot`、`args`、`approvalMode`、`requireApproval`、`sessionId`、`reviewed`（`autoReview` 权限必须为 `true`，否则 `AUTO_REVIEW_REQUIRED`）；返回标准结果封套（审批挂起为 HTTP 202） |
| `POST /api/tools/register` | 注册外部工具描述符（`github/plugin/subagent/builtin`，拒绝 `native` 与非法名） |
| `POST /api/tools/track` | 外部工具任务生命周期：`phase: begin / log / progress / artifact / finish / cancel / review`；`begin` 在 `autoReview` 下需 `reviewed:true`；`review` 记录自动审查拒绝/失败（`AUTO_REVIEW_DENIED` / `AUTO_REVIEW_FAILED`） |
| `POST /api/tools/artifact/open` | 在资源管理器中定位任务产物（只接受该任务 `artifacts` 中记录的路径） |
| `GET /api/jobs/list`、`GET /api/jobs/get?id=` | 任务列表（含指标与最新事件序号）、单任务详情/日志/产物/封套 |
| `GET /api/jobs/metrics` | 运行中任务数、各状态计数、最近完成任务 |
| `POST /api/jobs/approve` | 批准/拒绝 `waiting_approval` 任务（`jobId` + `approved`/`decision`） |
| `POST /api/jobs/cancel` | 请求取消任务（适用于 queued / running / waiting_approval） |
| `POST /api/jobs/clear` | 清理已结束（succeeded / failed / cancelled）任务 |
| `GET /api/events`（SSE） | 事件流 `text/event-stream`，每条带递增 `id`；支持 `Last-Event-ID` 续传，20 秒轮换连接、5 秒心跳 |
| `GET /api/events/poll?since=&limit=` | 轮询事件兜底（默认返回最新序号之后的 200 条，最多 600 条） |
| `GET /api/audit/tail?limit=` | 最近审计记录与总条数 |
| `GET /api/audit/export` | 导出完整 JSONL 审计文件（`application/x-ndjson`，带 `Content-Disposition`） |
| `GET /api/checkpoints/list`、`POST /api/checkpoints/restore` | 列出检查点与一键回滚指定任务的文件修改（`jobId`）；恢复前校验完整性与路径，写入事件与审计 |
| `GET /api/mcp/list`、`POST /api/mcp/add\|remove\|refresh\|call` | MCP 服务与工具管理：列表、添加/更新并握手发现、移除、重连（指定 `id` 或全部）、经 ToolHost 调用 |
| `POST /api/mcp/rpc` | 本地 MCP JSON-RPC 2.0 服务端：`initialize / notifications/initialized / ping / tools/list / tools/call`（默认 `readOnly`，可用 `_meta.mode` / `mode` 指定权限） |
| `GET/POST/OPTIONS /api/proxy?target=<encoded-url>` | 转发到 HTTPS 接口（POST 请求体上限 4 MB，响应流式返回） |
| `POST /api/fs/list\|read\|search\|write\|edit\|delete` | 旧接口兼容：五档权限文件工具，内部经 `legacy_execute` 进入 ToolHost 并写审计 |
| `POST /api/exec` | 旧接口兼容：五档权限 PowerShell 执行（`fullAccess` / `autoReview`，`autoReview` 需 `reviewed:true`），经 ToolHost 执行；返回 `{ ok, exitCode, stdout, stderr, cwd }` |
| `GET /plugins/<id>/<rel>` | 插件包内静态资源（入口脚本、图标等，防穿越、8 MB、`no-store`） |
| `GET /plugin-runtime/<shim>.js` | 8 个内嵌 DSH / Node 兼容垫片（由前端动态 importmap 映射） |
| `POST /api/plugins/list\|install\|remove\|scan-dsh` | 插件列表、植入（`source`/`replace`，预检失败会拒绝并返回「缺什么 / 为什么不能装」）、移除、扫描本机 DSH 插件（需本地头与同源校验） |
| `POST /api/plugins/preflight` | 清单 v2 预检：返回插件信息 + 嵌套 `preflight:{ ok, installable, summary, missing[], problems[], errorCount, warningCount }`；不修改插件目录 |
| `POST /api/plugins/upgrade`、`POST /api/plugins/upgrade-workspace`、`POST /api/plugins/rollback` | 升级（按新目录清单 id 定位已安装插件，先备份 `.history`，激活失败由前端自动回滚）；准备 AI 升级暂存工作区（复制已安装插件到 `plugin-upgrade-workspaces/<id>`，供工作区 AI 修改）；回滚（`id` + 可选 `backupId`，回滚前先备份当前版本，可反复回退） |
| `POST /api/plugins/examples`、`POST /api/plugins/install-example`、`POST /api/plugins/install-template` | 列出 3 个官方示例、一键植入指定示例（`id`）、从模板创建四文件插件骨架（`id` / `title` 可选） |
| `POST /api/plugins/sandbox/fs` | 插件沙箱文件操作（`op` + `path`/`from`/`to`/`data` 等；仅限 `<数据根>\plugin-sandbox` 内） |

## 构建与自动化自检

环境要求：Windows 10/11 x64；系统已安装 Microsoft Edge WebView2 Runtime（Win11 自带）；构建期需要：

- **Rust（MSVC x64 目标）**：`x86_64-pc-windows-msvc` 工具链；`rustc 1.80+` 均可，开发时使用 `1.101.0`。脚本按 `BOUNDLSS_RUST_TC` → PATH 中的 `cargo.exe` → `%USERPROFILE%\.cargo` / `%USERPROFILE%\.rust-toolchain\active` 顺序自动查找。
- **MSVC 2022 C++ 生成工具**（`link.exe`，Hostx64\x64）与 **Windows 10/11 SDK**（`rc.exe`、um/ucrt 库）；脚本通过 `vswhere` 或常见目录自动探测。
- **Node.js 20+**（仅构建期：运行 esbuild 与 `npm test`；运行时不需要）。

```powershell
cd build-src
npm ci
npm run build:desktop    # node build.mjs → rc.exe app.rc → cargo build --release --offline --bin boundlss → 组装 boundlss-desktop
npm run build:sfx        # 先 build:desktop → node pack-sfx.mjs → cargo build --release --offline --bin boundlss-self-extract → 复制到桌面
npm run build:sfx -- -SkipDesktopBuild   # 仅重新打包 SFX（改了 README/载荷时用）
npm test                 # 运行全套自动化测试（不调用任何浏览器自动化工具）
```

桌面版隐藏参数（自检用）：

```text
boundlss.exe --smoke-test <report.json>      启动真实 WebView2 窗口、加载内嵌 UI、写报告后自动退出
boundlss.exe --server-only <portfile> [port] 仅启动进程内 HTTP 服务并写入实际端口（供集成测试）
boundlss.exe --port <port>                   指定本地服务端口启动桌面窗口
```

测试覆盖（`npm test`，`--test-concurrency=1`）：

1. **核心逻辑（core）**：状态清理与备份、Markdown 安全、SSE 流式解析、工具调用、GitHub、子智能体、上下文压缩、权限与工作区上下文、工作区图片多模态上下文与不支持图片接口的纯文本回退、多会话独立生成状态。
2. **桌面 UI（ui-local，jsdom）**：加载真实 `build-src/desktop/web/index.html` 与 `app.js`，走通设置、模型连接、流式对话、技能/快捷任务/工作区/文本与图片文件上传（缩略图/预览/持久化/不支持类型拦截）、GitHub 搜索与引用、手动压缩与摘要注入、子智能体派发与引用、备份导出/回退/导入、停止生成与重新生成、持久化与重置；新增后台生成中打开设置/返回首页/新建会话并并发启动第二个会话、侧栏运行标记、切回后台会话继续流式与停止、无阻断提示，以及回到底部按钮位于 `.chat-stage` 的结构断言。
3. **豆包工作台版（ui-workbench，jsdom）**：宿主 `postMessage` 握手与 RPC 冒烟测试。
4. **桌面壳与本地服务（desktop）**：验证 Rust exe / SFX 均为 x64 PE32+ GUI 子系统（无控制台）、源码与体积约束；真实启动进程内 HTTP 服务校验静态资源/404/405/413/HTTPS-only/4 MB 上限/真实 GitHub API 代理（经系统 VPN 代理）；真实启动 WebView2 桌面窗口冒烟（`--smoke-test`）；校验 Rust 绑定、右键菜单过滤、内存/挂起优化、单实例、最小化/还原、最大/还原；校验系统托盘源码（`Shell_NotifyIconW`、打开/退出菜单、`TaskbarCreated`、关闭隐藏到托盘、二次启动唤醒）；默认启动实测关闭窗口后进程存活且窗口隐藏、`/api/health` 继续可用、二次启动唤醒隐藏窗口、托盘“退出”命令干净结束进程；SFX `--extract-only` 字节一致解压、幂等跳过、覆盖替换、非法目标失败与 GUI 安装器窗口打开/关闭；校验桌面快捷方式与默认启动端口 `47913`。
5. **静态校验（static）**：工作台清单/CSP/图标/禁用 API；桌面内嵌前端无外链/内联脚本、CSS 无 `url()`/`@import`；Rust 源码安全不变量（HTTPS-only、4 MB 上限、TLS 校验未关闭、右键过滤、文件夹选择、无 `cmd.exe`/外部浏览器）；旧 C# 源码与托管 DLL 已移除。
6. **插件平台 2.0（plugins，7 项）**：真实启动 `--server-only` 临时实例，校验清单 v2 预检（能力/贡献点/未知能力/不支持钩子/运行时版本/空贡献提示与「缺什么·为什么不能装」摘要）、安装/升级/回滚与 `.history` 历史副本、3 个官方示例与模板四文件生成；保留本地头守卫、重复植入/覆盖/移除、DSH 扫描过滤噪声、沙箱读写/重命名/mkdtemp 与越界拒绝、静态插件与 8 个垫片资源、`defineTool` 参数归一化、schemastery 配置、path/crypto 垫片一致性；在 esbuild + Node 中加载 `plugins.js` 验证 `CAPABILITY_DENIED / CONTRIBUTE_DENIED / SLOT_READONLY / SLOT_INTERACTIVE`、工具/提示词/钩子/命令、四类 UI 插槽的只读/交互视图与 `setData / setDraft / toast`、配置热重载、启停/重载/移除清理与权限门控；jsdom 中走通插件页 v2 卡片与能力 chip、右栏/Slash 命令跳转、设置页交互卡片保存、输入区动作点击写入草稿、工具结果自定义渲染、预检嵌套结果解包与安装拦截、官方示例与模板按钮热插入、启停、移除确认与事件接线。
7. **工具内核（kernel，v1.1 新增）**：真实 `--server-only` 实例，验证本地头/Origin 守卫；`/api/tools/catalog` 版本与 22 个原生描述符字段；五档权限 ×（7 原生 + 4 外部）= 55 格矩阵；内置无头浏览器全链路验收（真实启动系统 Edge headless：`chat` 拒绝、`readOnly` 快照与只读动作、`readOnly` 拒绝点击/输入、`workspaceWrite` 点击/输入/选择/脚本、截图 PNG 与任务产物、`target="_blank"` 新标签页附着、`wait` 选择器、`autoReview` 未复核拒绝与复核放行、`close` 释放）；原生电脑操作验收（`list_windows` 真实枚举可见窗口、`state` 控件树、`screenshot` PNG 与 image 产物、`chat`/`readOnly` 交互动作拒绝、`close` 不清窗口）；诊断基线验收（静态指纹与 JSON 证据、`workspaceWrite` 拒绝命令、`autoReview` 未复核拦截、`fullAccess` 通过/失败/超时分类、`verify` 指纹比对）；原生多语言运行时验收（`detect` 运行时清单与版本、`analyze` JS/Python 项目主语言/框架/入口/推荐命令、`run` 显式命令与 `task=test` 自动解析、失败退出码与排障提示、`troubleshoot` 静态与运行失败分类、权限门控与 JobCenter 日志）；`autoReview` 联动（缺失 `reviewed` 返回 `AUTO_REVIEW_REQUIRED` 且不落盘、自动审查放行记为 `reviewed`、拒绝/失败以 `phase:"review"` 记录失败任务与审计、`fullAccess` 记为无需审核）；`INVALID_ARGS / UNKNOWN_TOOL / UNKNOWN_MODE / WORKSPACE_SCOPE_DENIED` 与审批链路（202 → 批准/拒绝 → 封套/日志/产物/审计）；外部工具注册与 `track` 生命周期；长命令任务刷新恢复、`/api/jobs/cancel` 时效（API < 500 ms、执行器 1 秒内感知、Job Object 杀掉进程树、事件完整）；SSE 流与 `Last-Event-ID` 重连不重放；审计 tail/export（NDJSON 字段完整、各类结果均有记录、产物打开仅限任务产物）；旧 `/api/fs/*`、`/api/exec` 兼容并写入 `sessionId:"legacy"` 审计。运行中心 UI 集成测试在 `ui-local.test.mjs`（含审核标记与审计「审核」列断言）。
8. **v1.2 新能力（v12.test.mjs，6 个测试点）**：独立 `BOUNDLSS_DATA_DIR` 启动 `--server-only` 实例，验证 `/api/health` 的「无界」品牌字段、核心框架摘要与能力清单、`/api/framework` 四项能力与 `coreServices` 元数据、`/api/openapi.json` 的 3.1 结构与关键路径（含 `/api/framework/convert/*` 与 `x-boundlss.frameworkCapabilities`）、未知 `/api/*` JSON 404；检查点在 `fs_edit` / `fs_write` 前自动快照、任务详情携带 `checkpoint`、一键回滚恢复原内容并删除新建文件、缺失任务返回 `CHECKPOINT_NOT_FOUND`、只读拒绝不落盘；MCP 客户端用真实 Node stdio 假服务完成 `initialize` 握手、`tools/list` 发现 `mcp.test-echo.echo`、描述符与 `inputSchema` 进入 ToolHost 目录、`/api/tools/execute` 经权限链执行并生成任务与审计、`chat` 档拒绝、`/api/mcp/rpc` 的 `initialize / tools/list / tools/call`（含提权与拒绝）、重连与移除后工具立即摘除、错误配置返回清晰错误码。

9. **v1.3 新能力（v13.test.mjs，9 个测试点）**：前端验证证据式写入门禁（无证据拒绝、口头声明/不同路径/失败读取不算、同路径读取或父目录列举放行、豁免/关闭/只读类不受限、同目标连续 3 次后带 `gateWarning` 放行）、技能通道（`mergeSkillCatalog`、`/apple-design` 展开、旧参考资料在 ≥2 条后续助手消息后折叠）与统一技能中枢（仅暴露单个 `skill` 工具、旧 9 名不出现、系统提示词无固定技能目录、`enableSkills` 关闭后隐藏）；Rust 集成验证 health 版本 `1.3.0` 与技能/设计/doctor 能力标记、离线知识包文件数与 HIG 124 篇/modern-web 217 篇计数、`skill_list / skill_read / skill_search` 离线读取、`skill_doctor` 与错误码 `retryable`、9 个新工具经 ToolHost、纯 `SKILL.md` 包转换识别/预检/不执行脚本的安全安装、缺失引用阻断与内置同名技能阻止覆盖，以及 `skill(action="auto")` 选中 apple-design、`POST /api/skills/route` 选中 click-path-audit、未命中不加载正文、强制 `tdd` 的 `max_chars` 截断、`list=14`、`read/search/hig/web/contrast/tokens/a11y/doctor` 动作分发、非法参数 `INVALID_ARGS` 与旧 `skill_list` 兼容别名。

10. **v1.4 / v1.5 新能力（v15.test.mjs，10 个子测试）**：DSH 0.4 兼容 RPC（`listBundles` 返回 `runtimeVersion` 与 `bundles`、版本豁免/版本列表、未知方法 `METHOD_NOT_FOUND`、兼容别名）；长期记忆写入后冻结快照不随会话中修改变化并附 `changedText` 变更注记、`refresh:true` 重新冻结、USER 级需显式确认、会话同步与中文关键词本地检索；技能库体检（失效引用 `BROKEN_PATH_WARN`）、归档移出 installed 目录并写 ledger、按名称恢复回 installed 目录；cron 缺配置任务创建即 `blocked_config`、`claim` 零模型调用（`llmCalls:0`）且首次通知、第二次不再通知、有效任务 `run-now` 后可被 claim；评测 SHA-256 指纹、6 组配对样本比较 `promoted:true`、样本不足不晋升、激活失败自动回滚且 `activeConfigId` 保持前一版本、append-only 计数；`http_fetch` 经本机 HTTP 服务验证 RSS 抓取/截断/`file://` 与带凭据 URL 拒绝/404 错误封套/`chat` 档拒绝；`daily_brief` 同批重复 URL 保留最高分、按分数排序并受 `maxItems` 截断、跨日 URL 去重、全部重复时 `written:false`、只读档拒绝；`transcribe_audio` 状态探测、错误扩展名与缺失文件错误码、只读档拒绝、使用测试编译的 fake whisper 可执行文件跑通真实成功路径并写出带正文的转写 Markdown；`capabilities/status` 中文模块名与就绪状态、不自动下载模型；前端测试验证对话框「+」菜单的计划/目标入口、选择后的模式提示与占位符、计划回复自动保存 Plan Canvas 并绑定会话、目标写入会话并注入系统提示词、内嵌计划卡片与绑定 chip/解绑、旧设置页「记忆与计划」标签与右侧计划检查器均已隐藏，且底层记忆冻结/会话检索/批注阻塞/verdict/版本冲突拒绝仍全部通过。

本机基线（2027-01-01，Rust x64 / Windows 11）：**106 / 106 通过**（`node --test --test-concurrency=1`，10 个测试文件；`ui-local.test.mjs` 22 项，`v15.test.mjs` 11 项含子测试）。完整构建与测试说明见 [docs/BUILD_AND_TEST.md](docs/BUILD_AND_TEST.md)。

## 常见问题

- **双击快捷方式没有反应**：确认桌面快捷方式指向 `boundlss-desktop\boundlss.exe`；若已有实例在运行（包括隐藏在托盘），程序会唤醒并显示已有窗口而不是重复启动。
- **点了关闭按钮程序去哪了**：boundlss 会隐藏到任务栏通知区域继续后台运行，类似 DeepSeek Harness；右键托盘图标选“打开 boundlss”即可恢复，或再次双击桌面快捷方式唤醒。若通知区域没看到图标，可点任务栏右下角 `^` 展开隐藏图标。
- **如何彻底退出 boundlss**：右键任务栏通知区域的 boundlss 图标，选择“退出 boundlss”；此时才会真正关闭 WebView2 与本地服务并结束进程。最小化仅降低后台资源占用，不等于退出。
- **提示 WebView2 无法启动**：安装 Microsoft Edge WebView2 Runtime（Win11 一般已内置）后重试；请确保 `WebView2Loader.dll` 与 `boundlss.exe` 位于同一目录。
- **端口 `47913` 被占用**：程序会自动尝试 `47914–47920`；不同端口对应不同本地存储来源，若更换端口后看不到旧会话，请关闭占用端口的程序后重新启动。
- **如何备份 / 恢复 / 清空**：设置 → 数据 → 导出 JSON 备份 / 导入备份文件 / 清空全部数据。清空会移除本机保存的会话、工作区、技能与密钥。
- **自定义接口返回 400**：确认 Base URL 以 `https://` 开头，必要时带 `/v1`；本机代理拒绝 `http://` 目标。
- **数据保存在哪里**：界面状态（含 Key，若开启记住）保存在 `%LOCALAPPDATA%\boundlss\WebView2`；植入的插件在 `%LOCALAPPDATA%\boundlss\plugins`，插件沙箱在 `%LOCALAPPDATA%\boundlss\plugin-sandbox`，MCP 服务配置在 `%LOCALAPPDATA%\boundlss\mcp\servers.json`，文件变更检查点在 `%LOCALAPPDATA%\boundlss\checkpoints`，工具审计日志在 `%LOCALAPPDATA%\boundlss\audit\tool-audit.jsonl`，电脑操作截图在 `%LOCALAPPDATA%\boundlss\computer\shots`，诊断证据在 `%LOCALAPPDATA%\boundlss\diagnose`。删除这些目录会清空对应数据。
- **运行中心里的任务刷新后还在吗**：任务记录保存在当前进程的 JobCenter 内存中，页面刷新不会重启桌面壳，所以会重新接回未完成任务、日志、进度与产物；退出 boundlss 后任务列表清空，但审计日志已落盘保留。
- **任务一直显示“等待审批”怎么办**：在运行中心点「批准」或「拒绝」；拒绝会以 `APPROVAL_DENIED` 取消并写入审计。若页面刷新后仍为等待审批，说明尚未做出决定。
- **审计日志能导出吗**：运行中心底部「工具调用审计」右上角点「导出 JSONL」，或直接访问本地 `GET /api/audit/export`（需 `X-Boundlss-Local: 1` 请求头）。
- **内置无头浏览器用什么浏览器、存在哪里**：复用系统已安装的 Microsoft Edge（优先）或 Google Chrome 的 headless 模式；`BOUNDLSS_BROWSER_EXE` 可指定其他 Chromium 内核浏览器路径。临时 profile 在 `%LOCALAPPDATA%\boundlss\browser\run-*`，截图在 `%LOCALAPPDATA%\boundlss\browser\shots\`；空闲 5 分钟或 boundlss 退出后进程自动清理。若网页需要登录态，可在 `workspaceWrite` 及以上权限下用 `browser` 的 `type` / `click` 在同一会话中操作，但临时 profile 不会读取你日常浏览器的 Cookie。
- **为什么无头浏览器点击被拒绝**：`readOnly`（仅可查看）只允许 `open / read / screenshot / wait / scroll / back / forward / reload / close` 等只读动作；需要点击、输入、按键、选择或执行脚本时，请切到「工作区内修改」「完全权限」或「自动审查」。
- **电脑操作 `computer` 需要什么权限、会动我的窗口吗**：`readOnly` 只能列应用/窗口、读取控件树和截图；点击、输入、按键、控件赋值、滚动、拖拽与激活窗口需要「工作区内修改」及以上，`autoReview` 仍需复核。`close` 只清除会话绑定，不会关闭真实窗口；在未要求时不要让它操作无关窗口。截图保存在 `%LOCALAPPDATA%\boundlss\computer\shots`。
- **诊断工具 `diagnose` 和直接运行命令有什么区别**：`diagnose` 会把 git 状态、复现命令的退出码/stdout/stderr、稳定指纹、分类与复验比对一起写成 JSON 证据，便于保留失败基线与证明修复有效；无 `command` 的静态基线在 `readOnly` 即可用，带 `command` 需要「完全权限」或「自动审查」。证据保存在 `%LOCALAPPDATA%\boundlss\diagnose`。
- **插件显示“不兼容”怎么办**：卡片与错误行会列出插件依赖的不支持模块（常见是 `node:child_process`）；这类 DSH 插件需要子进程能力，boundlss 出于本地安全边界不提供。可改用只依赖工具注册、提示词、钩子与 `node:fs/path/os/crypto/url/perf_hooks` 的插件，或复制一份官方示例 / 插件模板自行改造。
- **v1.2 插件和旧插件写法有什么区别**：清单 v2 在 `plugin.json` 写 `manifestVersion: 2`，用 `capabilities` 声明能力、`contributes` 声明工具/提示词/钩子/命令/面板/设置/输入区动作/渲染器。旧版或 DSH 插件不改也能继续用（兼容模式），但不能使用 UI 插槽、命令与结果渲染器；改造成 v2 后可获得完整能力门控与自定义视图。
- **插件升级失败会怎样**：升级前自动把旧版本备份到 `%LOCALAPPDATA%\boundlss\plugins\.history\<id>\`；新版本激活失败时前端自动调用回滚并恢复旧版本，旧版本继续可用。也可以在插件卡上点「回滚」手动切换历史版本。
- **插件被禁用了还占资源吗**：不会运行；停用会清理该插件注册的工具、提示词、钩子、命令、四类 UI 插槽与全部插件定时器，重新启用后再恢复。
- **插件安装为什么被拦住**：在「植入插件」弹窗查看预检面板，会明确写出「缺什么 / 为什么不能装 / 建议」，例如缺入口文件、未知能力、声明了扩展点却没在 `capabilities` 中开启对应能力、不支持的钩子事件或 `engines.boundlss` 版本太低。修复清单后重新预检即可。
- **为什么不再需要 .NET Framework**：桌面壳、服务与安装器已全部改为 Rust x64 原生程序；旧版 `.exe.config` 与 WebView2 托管 DLL 已移除。
- **与豆包工作台版的区别**：桌面版可持久化、可记住 Key、可代理自定义 HTTPS 接口；`harness-lite-workbench/` 是豆包宿主内的同源源码包，受宿主沙箱约束，状态仅保存在页面内存，未上传到账号。

## 参与贡献与开源许可

- 欢迎提交 Issue / Pull Request；提交前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 并运行 `npm test`。
- 本项目以 **MIT License** 开源，见 [LICENSE](LICENSE)。
- 第三方组件（Microsoft WebView2 Loader、开发期 npm 依赖等）见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 界面与交互参考 DeepSeek Harness 的轻量白色首页与工作区体验，以及 WorkBuddy 的右侧任务面板思路；桌面封装参考“桌面壳 + 内嵌界面 + 本地运行时”架构并重写为更轻量的 **Rust x64 原生 Win32 + WebView2** 实现。所有代码、文案与视觉资源均为本项目独立实现。

---

<p align="center"><sub>boundlss · 本地优先 · BYOK · MIT Open Source</sub></p>