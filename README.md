# Suggested Replies for Paseo

[![npm version](https://img.shields.io/npm/v/paseo-suggested-replies)](https://www.npmjs.com/package/paseo-suggested-replies)
[![GitHub Release](https://img.shields.io/github/v/release/schwarzgelben/paseo-suggested-replies)](https://github.com/schwarzgelben/paseo-suggested-replies/releases)
[![CI](https://github.com/schwarzgelben/paseo-suggested-replies/actions/workflows/ci.yml/badge.svg)](https://github.com/schwarzgelben/paseo-suggested-replies/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

English | [简体中文](#中文说明)

A zero-runtime-dependency [Paseo](https://paseo.sh) plugin (`id: suggested-replies`) that displays up to 3 follow-up reply suggestions above the composer after each completed interactive turn, reducing repetitive typing of common next steps.

![A suggested reply selected in the Paseo composer](assets/screenshot.png)

## Core Features

- **No extra model calls or network requests**: On `agent.open.before`, appends a short `[paseo-suggested-replies]` instruction via `appendSystemPrompt` so the active model emits a trailing `next-replies` fenced block in the user's language.
- **Draft-preserving composer editing**: Clicking a chip inserts it into an empty composer or appends it on a new line below your typed draft; subsequent clicks swap only the plugin-managed selection. `Shift`-click or long-press (`320ms`) toggles multi-selection, joining items with `\n` in selection order and restoring the original draft verbatim when all selections are toggled off.
- **Context-aware `Tab` cycling**: Registers action `cycle-reply` bound to `Tab` under scope `suggestions` (active only when no hand-typed draft is present and at most one suggestion is selected). On web, `Tab` declines when focus is inside a terminal or an unrelated form input.
- **Hidden `next-replies` rendering**: Registers `addCodeBlockRenderer` (`hide-next-replies`) to hide `next-replies` blocks in `context === "agent"` while streaming, when closed with valid candidates, or while unclosed with valid streaming lines. Disabling the plugin unregisters the renderer.
- **Strict candidate filtering**: Uses CommonMark fence parsing to extract only a closed trailing `next-replies` block, then strips list prefixes and one layer of outer quotes, collapses whitespace, deduplicates case-insensitively, caps at 3 items / 120 characters, and drops control/bidi characters, common credential patterns, and destructive shell commands.
- **Generative UI (`genui`) coordination**: Detects `render_ui` or `[paseo-plugin-genui]` on session open to avoid duplicating `FollowUps`, hides suggestions when a card requires input or submission (`genUiAutoYield`), falls back to static `FollowUps(...)` prompts when `next-replies` is absent (`genUiFollowUpsFallback`), and retains prior-turn suggestions and dismissal state across `[genui]` repair turns.
- **Per-host settings and status dot**: Stores 4 boolean preferences at `host` scope (`preferences`, v1) and renders a status indicator dot above the composer when the session is attached or running.

## Quick Start

### Prerequisites

- Paseo `>= 0.23.2` (declared in `paseo-plugin.json`)
- An agent provider supporting `appendSystemPrompt` (provider-specific availability `[待确认]`)
- Local development: Node.js `24` (used in `.github/workflows/ci.yml`; requires native execution of `.ts` imports in `node --test`, minimum Node.js version `[待确认]`)

### Install and Reload

Install from npm:

```sh
paseo plugin install npm:paseo-suggested-replies
# Or pin a specific version
paseo plugin install npm:paseo-suggested-replies@0.3.2
```

Or install from GitHub or a local checkout:

```sh
paseo plugin install git:schwarzgelben/paseo-suggested-replies
paseo plugin install .
```

`paseo plugin add` is an alias for `paseo plugin install`. After editing a local checkout, reload the plugin:

```sh
paseo plugin reload suggested-replies
```

### Local Development

```sh
npm install
npm run check
```

| Script | Command | Purpose |
| --- | --- | --- |
| `npm run typecheck` | `tsc --noEmit` | Run TypeScript type checks across `*.ts` and `*.tsx` |
| `npm test` | `node --test extract.test.mjs genui.test.mjs selection.test.mjs client.test.mjs server.test.mjs verify-package.test.mjs` | Run all 6 unit and integration test suites |
| `npm run verify:pkg` | `node scripts/verify-package.mjs` | Verify manifest assets, `OVERVIEW*.md` registry rules, cross-platform client import/DOM safety, and `npm pack --dry-run` tarball contents |
| `npm run check` | `npm run typecheck && npm test && npm run verify:pkg` | Full verification gate (matches CI) |

## Configuration and Usage

### Host Settings

The plugin registers settings screen `preferences` (`Suggested Replies`, `scope: "host"`, `version: 1`) in Paseo's plugin settings (`Settings → Plugins → Suggested Replies` `[待确认]`). No environment variables are read by this plugin.

| Key | UI Label | Default | Behavior |
| --- | --- | --- | --- |
| `enabled` | Enable suggested replies | `true` | Master switch. When `false`, skips `appendSystemPrompt` injection, clears cached suggestions, disables the other 3 toggles, and unregisters `hide-next-replies`. |
| `showStatusDot` | Show status indicator | `true` | Controls the status dot above the composer. Shown when subscribed, `enabled` and `showStatusDot` are `true`, and the session is either `attached` or `running`. |
| `genUiAutoYield` | Hide suggestions when cards need input | `true` | Hides the suggestion bar if any `ui` fence or `genui-block` item contains an interactive/submitting component or flag. |
| `genUiFollowUpsFallback` | Use suggestions from Generative UI | `true` | Extracts static string prompts from `FollowUps(...)` when `next-replies` yields no valid suggestions. |

If the host fails to load valid settings (`status !== "ready"`), the server fails closed (`enabled: false`).

### Composer Interactions and Shortcuts

| Action | Behavior |
| --- | --- |
| Click / tap a chip | Fills an empty composer or appends below existing text on a new line (without adding an extra newline if existing text ends with `\n` or `\r`), then focuses the end of the draft. Clicking another chip replaces only the plugin-inserted portion. Clicking an already-selected single chip keeps it selected. |
| `Shift`-click / long-press (`320ms`) | Toggles a chip in or out of multi-selection. When 2 or more chips are selected, chips show numeric order badges (`1`, `2`, `3`); the composer receives plain lines separated by `\n` in selection order (without number prefixes). Toggling all chips off restores the original draft byte-for-byte (including CRLF, trailing spaces, and blank lines). |
| Manual edit after selection | Releases plugin ownership of the previous selection so typed changes are not overwritten (rapid chip clicks within the `400ms` sync grace window keep provenance). |
| `Tab` (`cycle-reply`) | Inserts the first suggestion when empty, or cycles to the next suggestion when 1 suggestion is selected and at least 2 suggestions exist. Disabled when custom draft text exists, multiple suggestions are selected, or only 1 suggestion exists and is already selected. On web, declines when focus is in `[data-testid='terminal-surface']`, `.xterm`, or an `input`/`textarea`/`select`/`contentEditable` outside `[data-testid='message-input-root']`. The `Tab` hint badge is hidden on `ios` and `android`. Rebindable via action `Cycle through suggested replies` (`Settings → Shortcuts` `[待确认]`). |
| Click `×` button | Clears the bar immediately, preserves composer text, and calls `suggestions.dismiss` (`turnKey`) so the dismissed turn does not reappear on preference changes or `[genui]` repairs. |
| Send a message | `agent.turn.before` clears the current suggestions. |

### Status Indicator

- **Steady green dot**: `enabled` and `showStatusDot` are `true`, the session is `attached` (injected via `agent.open.before` or recovered from a prior valid `next-replies` block in timeline history), and the agent is not running.
- **Pulsing green dot**: `enabled` and `showStatusDot` are `true`, and `agent.status === "running"`.
- **Hidden**: When `enabled` or `showStatusDot` is `false`, the subscription is inactive, or an idle session is not `attached` (for example, when the provider does not support `appendSystemPrompt` and no prior `next-replies` block is found).

### Generative UI Interoperability

- **Detection on open**: `isGenUiActiveOnOpen` checks whether `request.tools` includes `render_ui` or `request.appendSystemPrompt` contains `[paseo-plugin-genui]`. When detected, appends an extra rule telling the model to omit `FollowUps` inside `ui`, place prompts in `next-replies`, and skip `next-replies` when the card already asks for submission.
- **Auto-yield (`genUiAutoYield`)**: Parses `ui` code fences (including indented or unclosed trailing fences) and timeline items where `type === "plugin"`, `kind === "genui-block"`, `pluginId === "genui"`, and `data.language === "ui"`. Strips strings and comments, then yields if the spec contains:
  - `Form`, `Plan`, `Decision`, `Findings`, `Other`, `Send`, or `Queue` calls;
  - `Button(...)` without a local action (`Copy`, `OpenUrl`, `Set`), since `Button` defaults to `Send`;
  - `comments: true` or `editable: true`.
- **FollowUps fallback (`genUiFollowUpsFallback`)**: Extracts static string literals from `FollowUps([...])`, `FollowUps(prompts: [...])`, or `FollowUps(varName)` where `varName` is a top-level static string array literal binding. Dynamic template interpolations (`${...}`) and concatenated expressions are ignored. Extracted items pass through the same sanitization pipeline as `next-replies`.
- **`[genui]` repair turns**: Consecutive user messages whose trimmed text starts with `[genui]` are grouped with the preceding original user turn. If the repaired turn itself produces no suggestions and no interactive card, suggestions from the original turn are retained (while respecting per-`turnKey` dismissal and still yielding if original plugin blocks—or original fences when the repair produced no `ui` specs—are interactive).

## Limitations and Notes

### Extraction and Filtering Rules

- **Trailing closed block only**: `extractReplies` follows CommonMark rules (up to 3 leading spaces, `` ` `` or `~` fence length ≥ 3, matching closing fence) and extracts only a closed `next-replies` block at the very end of the assistant message (ignoring trailing blank lines). Mid-message or unclosed blocks are not extracted as suggestions.
- **Normalization**: Strips leading list markers (`-`, `*`, `+`, `•`, `1.`, `1)`, `1、`) and one outer pair of quotes (`""`, `''`, `` `` ``, `「」`, `『』`, `“”`), collapses internal whitespace, and deduplicates case-insensitively.
- **Safety filters**: Rejects lines longer than 120 characters, lines containing ASCII or Unicode bidi/line-separator control characters, common credential formats (`-----BEGIN ... PRIVATE KEY-----`, `Bearer` tokens ≥ 16 chars, `sk-`, `gh[pousr]_`, `github_pat_`, `AIza`, `xox[bpas]-`), and destructive shell commands (recursive `rm` including quoted flags/redirections/nested quoted commands up to depth 2, `mkfs`/`mkfs.*`, `dd if=`, `curl`/`wget` piped to `sh`/`bash`, and fork bomb `:(){`).

### Code Block Hiding Boundaries

- Applies only in `context === "agent"`; file previews and other contexts keep Paseo's default Markdown renderer.
- Hides while `phase !== "complete"`. Once `phase === "complete"`, closed blocks stay hidden only if at least 1 valid suggestion remains after filtering (empty or fully filtered blocks stay visible), and unclosed blocks stay hidden only if they contain at most 3 valid non-empty candidate lines (optionally followed by a 1–2 char partial closing fence).

### Session Scope, History Recovery, and Permissions

- **Excluded sessions**: Skips `background` agents, archived agents (`archivedAt != null`), subagents (`parentAgentId` / label `paseo.parent-agent-id`), sessions delegated by `paseo-bots` (label `paseo-bots.asked-by`), and `agent.open.before` requests where `purpose !== "interactive"`.
- **Turn outcomes**: Only `agent.turn.after` with `outcome.kind === "completed"` populates suggestions; canceled or failed turns clear suggestions.
- **History lookback limits**: Reads the latest 30 timeline entries (`tail`), walking back up to 5 older pages of 40 entries (230 entries total) to locate the current turn boundary and any earlier interactive GenUI cards. If an older-page fetch fails while `genUiAutoYield` is `true` and the turn boundary has not been reached, the plugin conservatively yields and retries via another live subscriber when available; once the lookback window completes cleanly without finding interactive cards, suggestions from the inspected window are kept even on turns longer than 230 entries. Attachment recovery (`attached` status) walks back at most 2 older pages in total (counting pages already read for the current turn).
- **Recovery and access control**: Both `suggestions.watch` and `suggestions.dismiss` declare `workspace.read`. History recovery runs only for `idle` or `closed` eligible sessions; `agent.archive.after` clears all cached state. Every non-sanitized broadcast re-verifies agent visibility and eligibility per subscriber via `paseo.agents.ref(agentId).refresh()` and revokes access on denial.

Release history: [CHANGELOG.md](CHANGELOG.md).

---

## 中文说明

零运行时依赖的 [Paseo](https://paseo.sh) 插件（插件 ID：`suggested-replies`），在每轮交互式对话完成后于输入框上方展示最多 3 条后续回复建议，减少重复输入常见下一步指令。

![在 Paseo 输入框中选中一条回复建议](assets/screenshot-zh-CN.png)

### 核心特性

- **零额外模型调用与网络请求**：在 `agent.open.before` 阶段通过 `appendSystemPrompt` 追加 `[paseo-suggested-replies]` 简短指令，由当前模型直接按用户语言在回复末尾输出 `next-replies` 代码块。
- **保留原草稿的点击与多选**：点击建议时，空输入框直接填入，已有手动草稿则另起一行追加在末尾；继续点击其他建议仅替换插件写入的部分。`Shift`-点击或长按（`320ms`）可多选或取消，选中项按顺序以 `\n` 拼接填入草稿，全部取消后按原样恢复草稿。
- **受控 `Tab` 切换**：注册动作 `cycle-reply` 并默认绑定 `Tab`（作用域 `suggestions`），仅在无手动草稿且最多选中 1 条建议时激活；网页端焦点位于终端或其他表单控件时自动放行。
- **流式与完成态隐藏渲染**：通过 `addCodeBlockRenderer`（`hide-next-replies`）在 `context === "agent"` 下隐藏流式输出阶段、含有效建议的闭合块以及符合流式特征的未闭合 `next-replies` 块；关闭插件后自动注销渲染器。
- **严格提取与安全过滤**：按 CommonMark 规则仅提取末尾闭合 `next-replies` 块，清理列表前缀与单层首尾引号、折叠空白、不区分大小写去重、限制最多 3 条且单条 ≤ 120 字符，并过滤控制字符/双向控制符、常见凭据与破坏性 Shell 命令。
- **Generative UI（`genui`）协同**：会话启动时检测 `render_ui` 工具或 `[paseo-plugin-genui]` 标记以追加防重指令；交互/提交类卡片默认退让（`genUiAutoYield`）；缺少 `next-replies` 时提取卡片中静态 `FollowUps(...)` 文本兜底（`genUiFollowUpsFallback`）；跨 `[genui]` 自动修复轮次保留上一轮建议及手动关闭状态。
- **主机级设置与状态指示点**：按 `host` 作用域存储 4 项布尔配置（`preferences`，v1），并在会话已挂载或运行中时于输入框上方显示绿色状态点。

### 快速开始

#### 运行前提

- Paseo `>= 0.23.2`（定义于 `paseo-plugin.json`）
- 支持 `appendSystemPrompt` 的 Agent Provider（各 Provider 具体支持情况 `[待确认]`）
- 本地开发：Node.js `24`（见 `.github/workflows/ci.yml`；测试依赖 `node --test` 直接执行 `.ts` 导入，最低兼容版本 `[待确认]`）

#### 安装与重载

从 npm 安装：

```sh
paseo plugin install npm:paseo-suggested-replies
# 或指定版本
paseo plugin install npm:paseo-suggested-replies@0.3.2
```

也可以从 GitHub 或当前本地克隆目录安装：

```sh
paseo plugin install git:schwarzgelben/paseo-suggested-replies
paseo plugin install .
```

`paseo plugin add` 是 `paseo plugin install` 的别名。修改本地目录代码后，执行以下命令重载插件：

```sh
paseo plugin reload suggested-replies
```

#### 本地开发

```sh
npm install
npm run check
```

| 脚本 | 实际命令 | 用途 |
| --- | --- | --- |
| `npm run typecheck` | `tsc --noEmit` | 检查全仓 `*.ts` 与 `*.tsx` 类型 |
| `npm test` | `node --test extract.test.mjs genui.test.mjs selection.test.mjs client.test.mjs server.test.mjs verify-package.test.mjs` | 运行全部 6 组单元与集成测试 |
| `npm run verify:pkg` | `node scripts/verify-package.mjs` | 校验 manifest 资源、`OVERVIEW*.md` 规范、跨端客户端导入/DOM 禁用规则及 `npm pack --dry-run` 打包清单 |
| `npm run check` | `npm run typecheck && npm test && npm run verify:pkg` | 完整校验流水线（与 CI 一致） |

### 配置与用法

#### 主机级配置

插件在 Paseo 注册了设置页 `preferences`（中文标题「追问建议」，`scope: "host"`，`version: 1`，对应菜单路径「设置 → 插件 → 追问建议」`[待确认]`）。插件不读取任何环境变量。

| 配置键 | 界面名称 | 默认值 | 行为说明 |
| --- | --- | --- | --- |
| `enabled` | 启用追问建议 | `true` | 总开关。关闭后停止在新会话注入提示词、清空当前建议、禁用其余 3 项开关，并注销 `hide-next-replies` 渲染器。 |
| `showStatusDot` | 显示状态指示器 | `true` | 控制输入框上方绿点。仅在订阅活跃、`enabled` 与 `showStatusDot` 均为 `true` 且会话处于已挂载或运行中时显示。 |
| `genUiAutoYield` | 需要输入或确认时隐藏建议 | `true` | 当本轮 `ui` 围栏块或 `genui-block` 卡片包含交互/提交组件或标记时，隐藏建议栏。 |
| `genUiFollowUpsFallback` | 使用卡片中的追问建议 | `true` | 当 `next-replies` 未产出有效建议时，尝试从卡片的 `FollowUps(...)` 提取静态建议文本。 |

若宿主无法加载有效配置（`status !== "ready"`），服务端采用 fail-closed 策略，默认按 `enabled: false` 处理。

#### 交互与快捷键

| 操作 | 行为 |
| --- | --- |
| 点击 / 轻点建议 | 输入框为空时直接填入；已有手动文字时另起一行追加（若原草稿已以 `\n` 或 `\r` 结尾则不重复换行），并将光标聚焦到末尾。切换点击其他建议仅替换插件插入的部分；再次单击已选中的单条建议不会取消选择。 |
| `Shift`-点击 / 长按（`320ms`） | 切换单条建议的选中状态以进行多选。选中 ≥ 2 条时，建议按钮上会显示顺序角标（`1`、`2`、`3`）；输入框草稿中写入的是按选择顺序以 `\n` 拼接的纯文本（不含编号前缀）。取消全部选择后，按字节原样恢复原草稿（保留 CRLF、行尾空格与空行）。 |
| 选中后手动编辑 | 释放插件对当前选中片段的接管，避免覆盖手动修改（`400ms` 异步同步宽限期内的连续快速点击仍保留接管状态）。 |
| `Tab`（`cycle-reply`） | 输入框为空时填入第 1 条；仅选中 1 条且总建议数 ≥ 2 时循环切换下一条。若存在手动草稿、选中多条，或仅 1 条建议且已填入，则不再拦截 `Tab`。网页端焦点位于 `[data-testid='terminal-surface']`、`.xterm`，或 `[data-testid='message-input-root']` 之外的 `input`/`textarea`/`select`/`contentEditable` 时自动放行。`ios` 与 `android` 端不显示 `Tab` 提示角标。可在快捷键设置中修改「切换追问建议」（菜单路径「设置 → 快捷键」`[待确认]`）。 |
| 点击 `×` 按钮 | 立即隐藏建议栏，保留输入框内容，并调用 `suggestions.dismiss` 按 `turnKey` 记录关闭状态，防止后续修改配置或 `[genui]` 修复导致本轮建议重新出现。 |
| 发送消息 | 触发 `agent.turn.before`，清空当前建议。 |

#### 状态指示点

- **常亮绿点**：`enabled` 与 `showStatusDot` 均为 `true`，会话已挂载（通过 `agent.open.before` 注入指令，或在历史回溯窗口内存在有效 `next-replies` 块），且 Agent 未在运行。
- **脉冲绿点**：`enabled` 与 `showStatusDot` 均为 `true`，且 `agent.status === "running"`。
- **不显示**：总开关或指示点关闭、订阅断开，或空闲会话未挂载（例如 Provider 不支持 `appendSystemPrompt` 且近期历史中无 `next-replies` 块）。

#### 与 Generative UI 协同

- **启动检测**：`isGenUiActiveOnOpen` 检测 `request.tools` 是否包含 `render_ui` 或 `request.appendSystemPrompt` 是否包含 `[paseo-plugin-genui]`。命中时追加指令，引导模型省略 `ui` 内的 `FollowUps`、将建议统一写入 `next-replies`，并在卡片已要求提交时省略 `next-replies`。
- **交互卡片退让（`genUiAutoYield`）**：解析 `ui` 代码块（兼容缩进块与流式未闭合尾部块）以及 `type === "plugin"`、`kind === "genui-block"`、`pluginId === "genui"` 且 `data.language === "ui"` 的时间线条目。剥离字符串字面量与注释后，出现以下任一元素即隐藏建议栏：
  - `Form`、`Plan`、`Decision`、`Findings`、`Other`、`Send`、`Queue` 调用；
  - 未显式使用本地动作（`Copy`、`OpenUrl`、`Set`）的 `Button(...)`（`Button` 默认等同于 `Send`）；
  - `comments: true` 或 `editable: true`。
- **FollowUps 兜底（`genUiFollowUpsFallback`）**：仅提取 `FollowUps([...])`、`FollowUps(prompts: [...])` 或 `FollowUps(varName)`（`varName` 为顶层静态字符串数组字面量绑定）中的静态字符串字面量，忽略 `${...}` 动态插值与表达式拼接；提取结果同样经过 `next-replies` 的清洗与安全过滤流程。
- **`[genui]` 自动修复轮次**：连续以 `[genui]` 开头的用户消息会被归并到前一条原始用户轮次。若修复轮次自身未产出建议且不含交互卡片，则沿用原始轮次建议并保留按 `turnKey` 的关闭记录（若原始插件卡片或修复后未替换的原始围栏卡片包含交互元素，仍会退让）。

### 限制与说明

#### 提取与过滤边界

- **仅识别末尾闭合块**：`extractReplies` 按 CommonMark 围栏规则（最多 3 个前导空格，`` ` `` 或 `~` 长度 ≥ 3，需匹配闭合围栏）解析，仅提取助手回复最末尾（忽略尾随空行）的闭合 `next-replies` 块；正文中间或未闭合的代码块不会提取为建议。
- **文本规范化**：去除行首列表标记（`-`、`*`、`+`、`•`、`1.`、`1)`、`1、`）与单层首尾配对引号（`""`、`''`、`` `` ``、`「」`、`『』`、`“”`），折叠内部空白并按小写去重。
- **安全过滤**：丢弃超过 120 字符的行、包含 ASCII 控制符或 Unicode 双向/行分隔控制符的行、命中常见凭据模式的行（`-----BEGIN ... PRIVATE KEY-----`、长度 ≥ 16 的 `Bearer` 令牌、`sk-`、`gh[pousr]_`、`github_pat_`、`AIza`、`xox[bpas]-`），以及命中破坏性 Shell 命令的行（递归 `rm`，含引号参数、重定向与最多 2 层嵌套引号命令；`mkfs`/`mkfs.*`；`dd if=`；`curl`/`wget` 管道执行 `sh`/`bash`；Fork 炸弹 `:(){`）。

#### 代码块隐藏边界

- 仅在 `context === "agent"` 时生效；文件预览等非对话上下文保留 Paseo 默认 Markdown 渲染。
- `phase !== "complete"` 期间一律隐藏；`phase === "complete"` 后，闭合块仅在过滤后仍至少保留 1 条有效建议时隐藏（空块或被全部过滤的块会显示出来），未闭合块仅在非空行 ≤ 3（忽略末尾 1–2 个反引号/波浪号的部分闭合围栏）且每行均通过安全校验时隐藏。

#### 会话范围、历史恢复与权限

- **跳过范围**：不处理后台任务（`background`）、已归档会话（`archivedAt != null`）、子 Agent（`parentAgentId` 或标签 `paseo.parent-agent-id`）、`paseo-bots` 委派会话（标签 `paseo-bots.asked-by`）以及 `purpose !== "interactive"` 的会话打开请求。
- **轮次结果**：仅当 `agent.turn.after` 的 `outcome.kind === "completed"` 时刷新建议；取消或失败轮次会清空建议。
- **时间线回溯上限**：默认拉取尾部 30 条记录；为定位当前轮次边界及前置交互式 GenUI 卡片，最多向前翻 5 页（每页 40 条，共 230 条）。开启 `genUiAutoYield` 且翻页拉取发生错误时，插件会保守退让并在有其他在线订阅者时回退重试；若正常扫描完 230 条窗口均未发现交互式卡片，即使该轮次超过 230 条，仍会保留当前回复中的有效建议。恢复 `attached` 状态最多向前翻 2 页（计入前述已读页数）。
- **恢复与权限校验**：`suggestions.watch` 与 `suggestions.dismiss` 均声明 `workspace.read` 权限。历史恢复仅针对 `idle` 或 `closed` 状态的合规会话；会话归档（`agent.archive.after`）会清理全部缓存状态。每次广播非空状态前，服务端都会通过 `paseo.agents.ref(agentId).refresh()` 对每个订阅方复核可见性与资格，鉴权失败时撤销订阅并推送清空事件。

版本变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## License

[MIT](LICENSE)
