---
name: skill-comply
description: Visualize whether skills, rules, and agent definitions are actually followed — auto-generates scenarios at 3 prompt strictness levels, runs agents, classifies behavioral sequences, and reports compliance rates with full tool call timelines. Use when checking whether agents actually follow the skills, rules, and definitions they were given, rather than assuming they do.
metadata:
  origin: ECC
tools: fs_read, fs_write, fs_edit, fs_search, run_command, spawn_subagent, spawn_subagents
---

# skill-comply: Automated Compliance Measurement

Measures whether coding agents actually follow skills, rules, or agent definitions by:
1. Auto-generating expected behavioral sequences (specs) from any .md file
2. Auto-generating scenarios with decreasing prompt strictness (supportive → neutral → competing)
3. Running `claude -p` and capturing tool call traces via stream-json
4. Classifying tool calls against spec steps using LLM (not regex)
5. Checking temporal ordering deterministically
6. Generating self-contained reports with spec, prompts, and timelines

## Supported Targets

- **Skills** (`skills/*/SKILL.md`): Workflow skills like search-first, TDD guides
- **Rules** (`rules/common/*.md`): Mandatory rules like testing.md, security.md, git-workflow.md
- **Agent definitions** (`agents/*.md`): Whether an agent gets invoked when expected (internal workflow verification not yet supported)

## When to Activate

- User runs `/skill-comply <path>`
- User asks "is this rule actually being followed?"
- After adding new rules/skills, to verify agent compliance
- Periodically as part of quality maintenance

## Usage

```bash
# Full run
uv run python -m scripts.run ~/.claude/rules/common/testing.md

# Dry run (no cost, spec + scenarios only)
uv run python -m scripts.run --dry-run ~/.claude/skills/search-first/SKILL.md

# Custom models
uv run python -m scripts.run --gen-model haiku --model sonnet <path>

# Long multi-step workflows: raise the per-scenario turn cap and timeout
uv run python -m scripts.run --max-turns 120 --timeout 2400 <path>

# Copy a directory (plans, config, sources) into every scenario sandbox
uv run python -m scripts.run --fixtures ./fixtures <path>
```

| Flag | Default | Meaning |
|---|---|---|
| `--spec FILE` | none | Reuse a saved compliance spec instead of generating one. Generated specs are saved beside the report as `<report>.spec.yaml`, then numbered if that name exists; the report names its spec. Reuse keeps the measured steps fixed, while scenarios are still regenerated |
| `--max-turns N` | 30 | Turn cap per scenario |
| `--timeout S` | 900 | Seconds per scenario; on timeout the partial trace is still graded and a warning is logged |
| `--gen-timeout S` | 600 | Seconds per `claude -p` call that generates the spec, generates scenarios or classifies a trace; on timeout the run exits 1 without a new report; raise this value and rerun |
| `--fixtures DIR` | none | Copied into each sandbox (links/reparse points rejected, `.git` skipped case-insensitively at any depth) |
| `--allowed-tools LIST` | `Read,Write,Edit,Bash,Glob,Grep` | Replaces the comma-separated tool pre-approval list; other tools are not blocked. Add `Skill` to the full default list to pre-approve skill calls. This does not install skills: provide discoverable targets, for example `.claude/skills/<name>/SKILL.md` through `--fixtures` |

### Sandbox

Each scenario uses a private per-user directory under the OS temporary directory. This is fixture isolation, not an ECC sandbox tier or a network/credential isolation boundary. It holds the files the scenario lists under `files:` plus any `--fixtures`, committed as a baseline. It has a local bare `origin` with `origin/HEAD` set, so push and merge steps work offline. A stub `gh` is first on `PATH`: it explicitly simulates `pr create`, `pr view`, `pr list` and `repo view` and fails on other subcommands. Reports label this boundary and any timeout; they cannot establish that a real PR, merge or hosted check succeeded. Auxiliary `.bin` and `.origin.git` directories are replaced only when they carry matching tool-owned metadata.

## Key Concept: Prompt Independence

Measures whether a skill/rule is followed even when the prompt doesn't explicitly support it.

## Report Contents

Reports are self-contained and include:
1. Expected behavioral sequence (auto-generated spec)
2. Scenario prompts (what was asked at each strictness level)
3. Compliance scores per scenario
4. Tool call timelines with LLM classification labels

### Advanced (optional)

For users familiar with hooks, reports also include hook promotion recommendations for steps with low compliance. This is informational — the main value is the compliance visibility itself.

## boundlss 适配（本地补充）

- 在 boundlss 中默认只支持 `--dry-run` 式静态产出：根据规则 / 技能文件生成预期行为序列（spec）与三档提示严格度场景，不默认调用真实模型，也不调用外部 `claude -p`。
- 工具映射：Read → `fs_read`，Write/Edit → `fs_write` / `fs_edit`，Glob/Grep → `fs_list` / `fs_search`，Bash → `run_command`。若用户要求实际运行评估，先说明需要外部命令与模型授权并检查本机可用性；未获明确授权时只交付 dry-run 场景与说明。
- 读取技能或规则文件用 `skill read` 或 `fs_read`，结果写入工作区用 `fs_write`；不得伪造执行轨迹或合规分数。
