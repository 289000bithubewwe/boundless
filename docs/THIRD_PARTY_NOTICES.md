# 第三方内容与开源许可声明（v1.5.0）

boundlss v1.5.0（含 v1.4.0 / v1.3.0）在 `boundlss.exe` 内置了一份**离线知识包归档**（`build-src/resources/packs.pack`）。归档保留上游原文与许可文件，仅做了面向本地离线检索的格式转换、目录整理与打包；运行时不会联网下载、不执行上游脚本。原始来源与固定版本如下。

## 1. Apple Design Skill 与 Apple Human Interface Guidelines 原文

- **仓库**：<https://github.com/dickwu/apple-design-skill>
- **固定提交**：`1a49b2289d23e34be196334786c8d176827586a5`
- **许可证**：技能结构、脚本与提示模板为 **MIT**；`references/hig/` 下 Apple Human Interface Guidelines 原文版权归 **Apple Inc.** 所有。
- **收录范围**：`SKILL.md`、`LICENSE`、`NOTICE.md`、`README.md`、`AGENTS.md`、`references/`（含 124 篇 HIG 原文）、`scripts/` 与 `assets/`。
- **来源与日期**：HIG 原文来自 Apple 官方 Human Interface Guidelines（<https://developer.apple.com/design/human-interface-guidelines/>），通过上游仓库固定提交获取；离线包整理日期 **2026-12-29**。
- **修改说明**：未改写 HIG 原文正文与 Apple 版权声明；仅为 boundlss 做了离线归档、目录映射与全文检索索引。Apple、Apple Human Interface Guidelines 及相关名称是 Apple Inc. 的商标或版权内容，本项目与 Apple 无隶属或背书关系。

## 2. modern-web-guidance

- **仓库**：<https://github.com/GoogleChrome/modern-web-guidance>
- **固定版本**：`v1.0.5`（提交 `f86bda736bdb4cf7391e097b74adb0c2c8b700d0`；与 npm 包 `modern-web-guidance@1.0.5` 的 `gen/` 目录一致）
- **许可证**：代码为 **Apache-2.0**；指南正文为 **CC-BY-4.0**（归档内保留上游 `LICENSE` 及许可说明）。
- **收录范围**：`guides/` 下 217 篇指南 Markdown，以及 `guides.json`、`guide-chunks.i8`、`query-words.i8`、`legacy-scan.mjs` 等离线检索数据。
- **修改说明**：保留原文与归属说明；仅将其打包进离线归档供 `web_guidance_search` / `skill_read` 检索读取，不修改指南内容、不默认执行 `legacy-scan.mjs`。

## 3. demolab

- **仓库**：<https://github.com/google-gemini/demolab>
- **固定提交**：`19edd061dae1c4d792928177b7b8a16f0de8e7b6`
- **许可证**：**Apache-2.0**
- **收录技能**：`deep-research`、`gemini-frontend-design`、`nano-banana-parallax`、`research-visuals`（共 4 个）。
- **修改说明**：保留原始 `SKILL.md`、许可证与资源；仅整理进离线包与 `skill_list` / `skill_read` 索引，不自动安装依赖或执行脚本。

## 4. ECC（affaan-m/ECC）

- **仓库**：<https://github.com/affaan-m/ECC>
- **固定提交**：`88e768f5966094ce7ee163d205ce61c0a566ae31`
- **许可证**：**MIT**
- **收录技能（8 个）**：`plan-orchestrate`、`plan-canvas`、`council`、`santa-method`、`click-path-audit`、`skill-comply`、`tdd-workflow`、`strategic-compact`。
  - 说明：该固定提交没有 `plan` / `plan-prd` 目录，规划编排以仓库中实际存在的 `plan-orchestrate` 代替。
- **修改说明**：保留技能原文与许可文件；仅做离线归档与索引。面向 boundlss 本地适配：在相关 `SKILL.md` 末尾追加了 `## boundlss 适配（本地补充）` 一节（说明本地工具映射与离线使用方式），并将 `skill-comply` 的 frontmatter `tools` 字段改为 boundlss 原生工具名 `fs_read, fs_write, fs_edit, fs_search, run_command, spawn_subagent, spawn_subagents`；不改动原有技能语义与许可文本。

## 5. 分发与合规提示

- 上述上游各自的 `LICENSE`、`NOTICE.md` 等文件随原文一并保存在 `build-src/resources/packs/<包名>/` 与内置归档内。
- 如果二次分发或修改了内置归档，请继续保留本声明及上游许可文件，并遵守 Apache-2.0、MIT、CC-BY-4.0 的署名与变更说明要求；Apple HIG 原文仅用于设计规范参考，不得暗示 Apple 背书。
- 可选本地能力包（MinerU、whisper.cpp、curl 等）不随 boundlss 分发，由用户自行安装并遵守其各自许可；boundlss 不自动下载模型或二进制。
- boundlss 自身代码以仓库根目录 `LICENSE`（MIT）为准。
