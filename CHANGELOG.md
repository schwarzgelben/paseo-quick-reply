# Changelog

All notable changes to `paseo-quick-reply` are documented in this file.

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
