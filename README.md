# Paseo Quick Reply

[![npm version](https://img.shields.io/npm/v/paseo-quick-reply)](https://www.npmjs.com/package/paseo-quick-reply)
[![GitHub Release](https://img.shields.io/github/v/release/schwarzgelben/paseo-quick-reply)](https://github.com/schwarzgelben/paseo-quick-reply/releases)
[![CI](https://github.com/schwarzgelben/paseo-quick-reply/actions/workflows/ci.yml/badge.svg)](https://github.com/schwarzgelben/paseo-quick-reply/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

English | [简体中文](#中文说明)

A zero-runtime-dependency [Paseo](https://paseo.sh) plugin that suggests 1-3 follow-up replies above the composer after each completed turn.

![Quick Reply preview](assets/screenshot.png)

## Features

- **Zero extra API calls**: uses Paseo's `appendSystemPrompt` hook on interactive sessions so the active model emits a hidden trailing `next-replies` fenced block directly in its reply.
- **Native hidden rendering**: registers a `next-replies` code block renderer (`addCodeBlockRenderer`) that hides the block during streaming (including typewriter reveals inside `genui-text` segments) and once closed with valid candidates, without altering Paseo's Markdown renderer.
- **Draft-preserving click-to-switch, Shift+click / long-press multi-select & Tab cycling**: click or tap any chip to fill and focus the composer—or append it on a new line below any existing custom draft without overwriting your text—while keeping the suggestion bar open with active highlighting (subsequent clicks swap only the trailing suggestion); hold `Shift` while clicking (or long-press on mobile and desktop) to toggle multiple suggestions joined on separate lines in selection order (with order badges, restoring your original draft if all suggestions are toggled off); press `Tab` to cycle through suggestions when the composer has no custom text and holds at most a single selected suggestion (rebindable via Settings -> Shortcuts).
- **Generative UI (`paseo-plugin-genui`) interoperability**:
  - Automatically detects when Generative UI is active on session open and appends concise coordination rules so follow-up prompts stay consolidated in `next-replies` instead of duplicating `FollowUps`.
  - Automatically yields (hides the suggestion bar) when the turn contains a submitting or approval UI card (`Form`, `Plan`, `Decision`, `Findings`, `Other`, `Send`/`Queue`/default `Button`, or `comments: true` / `editable: true`), while keeping suggestions active on display-only cards and local buttons (`Copy`, `OpenUrl`, `Set`).
  - Falls back to extracting static prompt strings from `FollowUps(...)` in `ui` fences or `render_ui` blocks (`genui-block`) when no `next-replies` block is present.
  - Preserves suggestions from the preceding user turn across `[genui]` `autoRepair` turns unless the repaired UI becomes interactive.
- **Session status indicator**: displays a small green dot at the top-right edge above the composer (steady when attached, pulsing while the agent is running).
- **Safe filtering**: CommonMark-aware trailing fence parser strips bullets/quotes, deduplicates, caps at 3 items / 120 chars, and filters out secret-like tokens and destructive shell commands (applied to both `next-replies` and `FollowUps` fallbacks).

## Installation

From [npm](https://www.npmjs.com/package/paseo-quick-reply) (recommended):

```sh
paseo plugin install npm:paseo-quick-reply
# or pin a specific version
paseo plugin install npm:paseo-quick-reply@<version>
```

From GitHub:

```sh
paseo plugin install git:schwarzgelben/paseo-quick-reply
```

From a local directory:

```sh
paseo plugin install /path/to/paseo-quick-reply
```

`paseo plugin add` is an alias for `paseo plugin install`. After editing locally, reload with:

```sh
paseo plugin reload quick-reply
```

## Requirements

- Paseo `>= 0.23.2`
- An agent provider that supports `appendSystemPrompt` (applies to newly created or reopened interactive sessions)

## Development

```sh
npm install
npm run check
```

- `npm run typecheck`: runs `tsc --noEmit`
- `npm test`: runs `node --test extract.test.mjs genui.test.mjs selection.test.mjs client.test.mjs server.test.mjs verify-package.test.mjs`
- `npm run verify:pkg`: validates manifest assets, `OVERVIEW*.md` registry rules, cross-platform client boundaries, and `npm pack` tarball contents

See [CHANGELOG.md](CHANGELOG.md) for release history.

---

## 中文说明

零运行时依赖的 [Paseo](https://paseo.sh) 插件：每轮交互式回复结束后，在输入框上方展示 1–3 条候选回复。

### 核心功能

- **零额外模型调用**：在交互式会话打开时通过 `appendSystemPrompt` 钩子追加简短指令，由当前模型直接在回复末尾输出隐藏的 `next-replies` 围栏块。
- **原生隐藏渲染**：通过 `addCodeBlockRenderer` 在流式输出期间（含 `genui-text` 文本段逐字展开阶段）及合法闭合后隐藏 `next-replies` 代码块，不影响工作区文件预览或关闭插件后的正常 Markdown 展示。
- **保留草稿的单击切换、Shift+单击 / 长按多选与 Tab 循环**：单击或轻点候选即可填入输入框并聚焦（不自动发送）；若输入框已有自定义文字，则保留原文并在下一行追加该候选，再次单击其他候选时仅切换末尾已追加的快捷回复；桌面端按住 `Shift` 单击或移动端/桌面端长按可在末尾按顺序多选拼接（显示顺序角标，全部取消后还原原有草稿）；输入框无自定义文字且为空或仅选中单条候选时按 `Tab` 循环切换（可在「设置 -> 快捷键」改键）。
- **Generative UI（`paseo-plugin-genui`）协同联动**：
  - 会话打开时自动检测 Generative UI 激活状态，仅在激活时追加精简防重规则，约定后续建议统一走 `next-replies`，避免与卡片内 `FollowUps` 重复。
  - 当本轮包含需要提交或审批的交互卡片（`Form`、`Plan`、`Decision`、`Findings`、`Other`、`Send`/`Queue`/默认发送型 `Button` 或 `comments: true` / `editable: true`）时自动退让隐藏；纯展示卡片与本地动作按钮（`Copy`、`OpenUrl`、`Set`）继续正常显示快捷回复。
  - 若本轮未输出 `next-replies`，自动从 `ui` 围栏块或 `render_ui` 写入的 `genui-block` 中兜底提取静态 `FollowUps(...)` 候选。
  - 兼容 `[genui]` 自动修复（`autoRepair`）回合，保留上一轮快捷回复及其关闭状态；若修复后的卡片转为交互提交类则正常退让。
- **会话状态指示点**：输入框上方右边缘显示绿色状态点（已挂载空闲时常亮，Agent 运行中呈呼吸动效）。
- **安全过滤**：遵循 CommonMark 围栏规则解析，清理列表符号与引号、去重、限制最多 3 条且单条不超过 120 字符，并过滤常见凭据特征与破坏性 Shell 命令（对 `next-replies` 与 `FollowUps` 兜底提取同样生效）。

### 安装与开发

从 [npm](https://www.npmjs.com/package/paseo-quick-reply) 安装（推荐）：

```sh
paseo plugin install npm:paseo-quick-reply
# 或指定版本
paseo plugin install npm:paseo-quick-reply@<version>
```

从 GitHub 或本地目录安装：

```sh
paseo plugin install git:schwarzgelben/paseo-quick-reply
paseo plugin install /path/to/paseo-quick-reply
```

- 本地重载：`paseo plugin reload quick-reply`（`paseo plugin add` 与 `install` 等价）
- 依赖要求：Paseo `>= 0.23.2`，且所用 Agent Provider 支持 `appendSystemPrompt`
- 验证命令：`npm install && npm run check`（含类型检查、单元测试与打包/规范校验）
- 变更日志：[CHANGELOG.md](CHANGELOG.md)

## License

[MIT](LICENSE)
