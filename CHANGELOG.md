# Changelog

All notable changes to `paseo-suggested-replies` (formerly `paseo-quick-reply`) are documented in this file.

## [0.3.2] - 2027-01-02

### Fixed
- **Long-turn suggestion preservation**: stopped discarding valid `next-replies` suggestions when a long tool-call turn exceeds the 230-entry lookback budget (`30 + 5 × 40`) without encountering any interactive GenUI cards; conservative yielding now applies only when an older-page pagination request explicitly fails while `genUiAutoYield` is enabled.

### Changed
- **Prompt guidance for display-only reports**: tightened `SYSTEM_INSTRUCTION` and `GENUI_COORDINATION_INSTRUCTION` so models keep appending `next-replies` after finished reports, task summaries, and display-only `ui` cards (charts, tables, status, acceptance, provenance, or local `Copy`/`OpenUrl`/`Set` buttons), skipping only on trivial acknowledgments or submitting cards.

### 中文摘要
- **修复超长回合误吞建议**：单轮时间线超过 230 条回溯上限（`30 + 5 × 40`）且窗口内未发现交互式 GenUI 卡片时，不再因未触及原始 `user_message` 而保守清空合法 `next-replies`；仅在向前翻页显式报错且开启 `genUiAutoYield` 时保守退让并回退重试。
- **收紧纯展示汇报提示词**：补充默认与 GenUI 协同提示词，明确要求模型在任务汇报、阶段总结及纯展示 `ui` 卡片（图表、表格、状态、Acceptance、Provenance 或本地 `Copy`/`OpenUrl`/`Set` 按钮）后继续输出 `next-replies`，仅在简单寒暄或已包含提交类交互卡片时省略。

## [0.3.1] - 2027-01-02

### Changed
- **Simplified Chinese display name**: updated the `zh-CN` listing title, settings title, and related UI labels to **追问建议** across `paseo-plugin.json`, `index.client.tsx`, `OVERVIEW.zh-CN.md`, and `README.md` to avoid naming collision with existing Chinese listings in the Paseo plugin registry.

### 中文摘要
- **简体中文展示名更新**：将 `paseo-plugin.json`、`index.client.tsx`、`OVERVIEW.zh-CN.md` 与 `README.md` 中的简体中文展示名及相关界面文案统一更新为「追问建议」，避免与 Paseo 官方插件库中已有同名中文条目冲突。

## [0.3.0] - 2027-01-02

### Breaking Changes
- **Global rename**: renamed npm package from `paseo-quick-reply` to `paseo-suggested-replies`, Paseo plugin ID from `quick-reply` to `suggested-replies`, system prompt deduplication tag from `[paseo-quick-reply]` to `[paseo-suggested-replies]`, and internal footer/settings identifiers accordingly.
- Existing users upgrading from `paseo-quick-reply` (`id: quick-reply`) should uninstall the old plugin (`paseo plugin remove quick-reply`) and install `npm:paseo-suggested-replies`, then re-apply any custom host preferences or shortcut bindings.

### 中文摘要
- **破坏性变更（全局更名）**：npm 包名由 `paseo-quick-reply` 更名为 `paseo-suggested-replies`，Paseo 插件 ID 由 `quick-reply` 更名为 `suggested-replies`，系统提示词标记由 `[paseo-quick-reply]` 更名为 `[paseo-suggested-replies]`，并同步更新内部组件/配置导出名与文档。
- 原 `paseo-quick-reply` 用户需执行 `paseo plugin remove quick-reply` 后改装 `npm:paseo-suggested-replies`，并按需重新配置主机偏好与快捷键。

## [0.2.5] - 2027-01-02

### Changed
- **Display name & copy update**: renamed user-facing plugin titles and descriptions to **Suggested Replies** / **回复建议** across `paseo-plugin.json`, `index.client.tsx`, `README.md`, `OVERVIEW.md`, and `OVERVIEW.zh-CN.md`, while keeping plugin ID `quick-reply` and npm package name `paseo-quick-reply` unchanged for in-place upgrades.
- **Repository metadata**: updated GitHub repository URLs and install links in `package.json` and `README.md` to `schwarzgelben/paseo-suggested-replies`.
- **Codebase & documentation cleanup**: extracted `shared/fences.ts` to unify CommonMark and GenUI fence scanning, streamlined server/client/shared state handling and test fixtures (88 passing tests), and rewrote `README.md`, `OVERVIEW.md`, and `OVERVIEW.zh-CN.md` against the current source code.

### Fixed
- Released `Tab` back to default navigation once a lone suggestion is already selected, and tightened idle-close history recovery, dismissal persistence, and turn-boundary pagination handling.

### 中文摘要
- 展示名与文案更新：将界面标题与描述统一更新为「Suggested Replies / 回复建议」（保留插件 ID `quick-reply` 与 npm 包名 `paseo-quick-reply`，老用户可平滑升级），并按源码核对重构 `README.md`、`OVERVIEW.md` 与 `OVERVIEW.zh-CN.md`。
- 仓库地址同步：将 `package.json` 与 `README.md` 中的 GitHub 仓库链接更新为 `schwarzgelben/paseo-suggested-replies`。
- 代码精简与边界修复：新增 `shared/fences.ts` 统一围栏扫描，精简服务端、客户端、共享逻辑与测试夹具（88 项测试通过），并修复仅 1 条建议填入后 `Tab` 释放、空闲回收历史恢复与分页边界处理。

## [0.2.4] - 2027-01-02

### Fixed
- **Per-subscriber live access & eligibility enforcement**: re-verified caller visibility and agent eligibility (`background` / excluded labels) on every state-exposing broadcast (`items`, `turnKey`, or `attached`), serialized per-subscriber pushes via `inFlightPush` so mid-flight access revocations always queue a sanitized clear strictly after in-flight initial pushes, gated negative pruning with subscriber-scoped verification sequence numbers (`latestVerifySeq`), and cleared prior-turn suggestions on transient verification errors during `agent.turn.before` without dropping healthy subscriptions.
- **Watch, preference-refresh & long-turn lookback races**: re-verified caller access when the agent lifecycle changes during initial `suggestions.watch` verification (e.g. close/reopen with the same ID) and prevented ineligible/superseded snapshots from exposing cached state; expanded current-turn lookback budget up to 5 older pages (230 entries) with conservative auto-yield on incomplete boundaries and fallback to remaining live subscribers across verify, tail, and older-page failures; treated `invalid` settings states consistently as fail-closed across `read()` and `subscribe()` while waking cold-start hooks immediately on early `subscribe()`.
- **Draft echo reconciliation**: switched `ManagedDraftState` pending echo tracking to an ordered FIFO queue (`pendingEchoes`) so rapid repeated writes (`A -> B -> A`), multi-select toggles, and host-coalesced echoes preserve plugin provenance without settling prematurely.
- **Command filtering, GenUI scanning & package verifier**: replaced the recursive `rm` regex with a command-segment tokenizer covering quoted flags, fd/file redirections (`2>&1`, `>--`, `&>`, `-r>log`), nested quoted shell invocations, English apostrophes, and colon/CJK punctuation boundaries without cross-command false positives; extended multiline expression continuation and commented member-call checks in `shared/genui.ts`; expanded `scripts/verify-package.mjs` to cover `.mts`/`.cts`, all test/spec naming conventions, and parenthesized/comma/concatenated/template dynamic `import()` and `require()` checks (with dedicated unit tests in `verify-package.test.mjs`).

### Changed
- **Codebase simplification & redundancy cleanup**: consolidated repeated subscriber revocation, sanitized clearing, lifecycle token checks, push tracking, preference transitions, and draft reconciliation paths across `index.server.ts`, `index.client.tsx`, `shared/*.ts`, and `scripts/verify-package.mjs`; removed unused exports/helpers (`isSameSelection`, `formatSelectedPrompt`, stale `agentId`-reset effect) and deduplicated overlapping tests (75 passing tests total).

### 中文摘要
- 权限与广播竞态加固：所有暴露会话状态（`items`/`turnKey`/`attached`）的广播均按订阅者实时复核访问权限与 Agent 资格；通过 `inFlightPush` 串行化单订阅者推送，确保首包在途期间撤权时净化清空包严格排在其后；以订阅者级校验序号（`latestVerifySeq`）隔离过期否定结果，并在 `turn.before` 遭遇瞬态校验错误时仍清空上一轮残留候选且保留订阅。
- 订阅恢复、设置刷新与长回合回溯加固：首次 `watch` 校验期间发生会话重开时二次复核权限且不透出旧缓存；当前回合向前翻页预算扩展至 5 页（230 条）并在边界不完整时保守退让，设置刷新期间首订阅者断开或翻页报错时自动回退至其余在线订阅者；`settings` 的 `invalid` 状态在 `read()` 与 `subscribe()` 下统一 fail-closed，且早到的 `subscribe()` 立即唤醒冷启动钩子。
- 输入框草稿与提取/构建校验加固：`ManagedDraftState` 改为有序 FIFO 队列（`pendingEchoes`），修复 400ms 宽限窗口内 `A -> B -> A` 重复写入提前结束同步的问题；以命令分段分词器替代递归 `rm` 正则，覆盖引号选项、重定向、嵌套子 Shell 及中英文标点边界；完善 GenUI 多行表达式续接与带注释成员调用过滤；升级 `verify-package.mjs` 覆盖 `.mts`/`.cts`、全量测试文件命名及变形动态 `import`/`require` 拦截，并补充 `verify-package.test.mjs`。
- 全仓精简与文档同步：合并服务端/客户端/共享模块重复控制流与状态同步路径，清理未用导出、历史兼容残留与重叠测试，并同步更新 `README.md` 测试说明（75 项测试全通）。

## [0.2.3] - 2027-01-02

### Added
- Draft-preserving click and multi-select: clicking a suggestion when the composer already contains custom text now appends it on a new line below your draft instead of overwriting it, tracks explicit plugin provenance (`ManagedDraftState`) so hand-typed text (even lines identical to a candidate) is never overwritten or Tab-hijacked, and restores the original draft byte-for-byte (preserving CRLF, indentation, and trailing blank lines) when all selections are toggled off.
- Client lifecycle integration tests in `client.test.mjs` mounting the real `index.client.tsx` footer and dynamic code-block renderer (56 passing tests total).

### Fixed
- **Access control & subscription hygiene**: verified caller visibility via `ctx.paseo.agents.ref(agentId).refresh()` before returning cached suggestions or accepting `suggestions.dismiss`; cleaned up failed initial subscription pushes and switched to per-subscriber `Map<PushFn, PaseoApi>` so multi-client unsubscribes retain an active caller context.
- **Settings & async state-machine hardening**: awaited `settings.read()` before injecting prompts on cold start (preventing late reads from overriding `subscribe()` and failing closed on read errors); bound preference-triggered refreshes with token/epoch and eligibility checks (`background` / excluded labels); invalidated offline cached suggestions when GenUI toggles change.
- **Client lifecycle safety**: cleared suggestions and disabled the `Tab` scope when `useSubscription()` transitions to `closed` or `error`; keyed `QuickReplyFooter` by `agentId` to prevent cross-session state bleed on agent switch.
- **GenUI & safety filtering**: walked back older timeline pages when a long tool-call turn pushes earlier interactive GenUI cards past the 30-entry tail window; verified `pluginId === "genui"` on `genui-block` timeline items; scanned top-level `FollowUps` bindings across multiline comments and rejected dynamic chained expressions; extended candidate filtering to block `github_pat_` tokens, recursive `rm -r`/`--recursive`, and Unicode bidirectional control characters.
- **Contracts & build guardrails**: bounded `turnKey` to `<= 256` characters and required non-empty `turnKey` on `suggestions.dismiss`; upgraded `scripts/verify-package.mjs` to recursively scan `shared/` using the TypeScript AST for all static, dynamic `import()`, and `require()` Node built-in imports.

### 中文摘要
- 新增「保留草稿的换行追加」交互：输入框已有文字时点击快捷回复改为在下一行追加并仅切换末尾候选；通过显式写入来源追踪（`ManagedDraftState`）保护手写内容（即使与候选同文也不误删、不抢占 `Tab`），取消全部候选后逐字还原原始草稿（保留 CRLF、缩进与末尾空行）。
- 服务端加固：为 `suggestions.watch` 与 `suggestions.dismiss` 补齐调用方 Agent 可见性校验；修复 `settings.read()` 冷启动竞态与设置变更异步刷新竞态、后台 Agent 资格校验、离线缓存失效及首推失败订阅泄漏。
- 客户端与提取器加固：监听 `useSubscription` 终止态清空旧候选；为 `QuickReplyFooter` 增加 `key={agentId}` 防跨会话混用；长工具调用回合向前分页补齐本轮 GenUI 卡片判断；校验 `genui-block` 的 `pluginId`、修复多行注释与动态表达式误解析，并补齐 `github_pat_`、`rm -r` 与 Unicode 双向控制字符过滤。
- 契约与校验加固：统一 `turnKey` 长度上限 256 并禁止空键 dismiss；新增覆盖真实 `index.client.tsx` 生命周期的客户端集成测试（56 项全通）；升级 `verify-package.mjs` 递归扫描 `shared/` 并以 TypeScript AST 拦截全部 Node 内置模块导入。

## [0.2.2] - 2027-01-02

### Added
- Granular per-host preferences in Settings -> Plugins -> Quick Reply: toggle the session status indicator dot (`showStatusDot`), Generative UI interactive-card auto-yield (`genUiAutoYield`), and `FollowUps` fallback extraction (`genUiFollowUpsFallback`).
- Multi-page timeline lookback (up to 2 older pages) to recover session `attached` status after plugin reloads or daemon restarts even across long tool-call turns.
- Client-side decision module (`shared/client-logic.ts`), unit test suite (`client.test.mjs`), and package/manifest/cross-platform guardrails (`scripts/verify-package.mjs`, wired into `npm run check` and CI).
- Localized Simplified Chinese screenshot (`assets/screenshot-zh-CN.png`) declared in `paseo-plugin.json`.

### Fixed
- Fixed missing green status indicator dot on iOS and other clients after plugin reloads when the latest turn omitted `next-replies`, and separated idle/running `StatusDot` rendering to avoid mixing React Native native-driver animated styles with static values on iOS Fabric.
- Hid the `Tab` shortcut keycap badge on touch mobile platforms (`ios` / `android`) and refined compact-screen chip touch feedback and status-dot alignment.

### 中文摘要
- 设置页新增细粒度偏好开关：会话状态绿点开关、Generative UI 交互卡片自动退让开关与 `FollowUps` 兜底提取开关。
- 修复插件重载/切源后末条回复无 `next-replies` 时空闲会话绿点消失的问题，支持跨超长工具链回合向前回溯恢复 `attached` 状态，并隔离 iOS 端 `StatusDot` 的空闲与运行态动画渲染。
- 移动端（iOS / Android）自动隐藏无物理键盘时的 `Tab` 快捷键角标，优化窄屏按压反馈与对齐。
- 新增客户端逻辑单元测试（`client.test.mjs`）、CI 打包与跨平台静态护栏（`scripts/verify-package.mjs`）以及简体中文插件商店截图。

## [0.2.1] - 2027-01-02

### Fixed
- Removed `registry-url` from `actions/setup-node@v4` in `.github/workflows/publish.yml` so GitHub Actions OIDC Trusted Publishing runs cleanly without placeholder `NODE_AUTH_TOKEN` interference.
- Verified end-to-end automated npm publishing with SLSA v1 provenance.

### 中文摘要
- 移除 `.github/workflows/publish.yml` 中干扰纯 OIDC 发布的 `registry-url` 配置，打通无长期 Token 的 GitHub Actions OIDC 自动发布与 SLSA v1 provenance 签发。

## [0.2.0] - 2027-01-02

### Added
- Zero-config Generative UI (`paseo-plugin-genui`) interoperability: session-open prompt deduplication, automatic yielding on submitting/approval UI cards, static `FollowUps(...)` fallback extraction, `[genui]` auto-repair turn preservation, and flicker-free hidden rendering inside `genui-text` typewriter segments.
- Public npm package metadata and GitHub Actions OIDC Trusted Publishing workflow.
- Bilingual `README.md`, `OVERVIEW.md`, and `OVERVIEW.zh-CN.md`.

### 中文摘要
- 新增与 Generative UI（`paseo-plugin-genui`）的零配置协同联动（提示词防重、交互卡片自动退让、`FollowUps` 静态兜底提取、`[genui]` 自动修复状态保留及 `genui-text` 隐藏块防闪烁）。
- 完善 npm 公开包元信息、OIDC 自动发布工作流与中英文双语文档。

## [0.1.1] - 2027-01-01

### Changed
- Tightened the appended system prompt instruction to reduce per-session token overhead.
- Added long-press multi-select support on touch devices and desktop.

### 中文摘要
- 精简追加的系统提示词以降低每会话 Token 开销，并新增移动端与桌面端长按多选拼接支持。

## [0.1.0] - 2027-01-01

### Added
- Initial release of Paseo Quick Reply (`next-replies` extraction, hidden code block rendering, click-to-fill, Shift+click multi-select, Tab cycling, and session status dot).

### 中文摘要
- 首个版本发布，支持 `next-replies` 提取、隐藏代码块渲染、单击填入、Shift+单击多选、Tab 循环切换与会话状态绿点。
