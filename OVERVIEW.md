After your agent completes a reply, up to three suggested follow-ups appear above the composer. Click or tap one to add it to your draft, then edit before sending.

## Using suggestions

- If you already have text in the composer, the suggestion is appended on a new line below it. Clicking another suggestion replaces only the plugin-inserted part.
- Press `Tab` to insert the first suggestion or cycle through the rest. `Tab` is active only when the composer has no custom text and holds at most one selected suggestion (and keeps its normal behavior once a lone suggestion is selected, or on web inside a terminal or another form field).
- `Shift`-click or long-press to toggle multi-selection. Selected suggestions are inserted on separate lines in selection order, with order badges shown on the chips when two or more are selected. Deselecting all of them restores your original draft verbatim.
- Click the close button (`×`) to dismiss the current turn’s suggestions while keeping your draft. Sending a message also clears the bar.

## Settings and status indicator

In **Settings → Plugins → Suggested Replies**, you can configure four per-host toggles (all enabled by default): enabling suggested replies, showing the status indicator dot, hiding suggestions when a card needs input, and falling back to static card prompts.

When enabled, a steady green dot above the composer indicates the current session is attached; it pulses while the agent is running. You can rebind the `Tab` shortcut under **Cycle through suggested replies** in **Settings → Shortcuts**.

## Generative UI

By default, the plugin hides the suggestion bar when a Generative UI card asks for input or submission (such as forms, plans, decisions, findings, or submit buttons). The bar stays visible for read-only cards and local actions such as copying text, opening a link, or updating local state.

When the agent provides no `next-replies` suggestions, the plugin can fall back to static `FollowUps` prompts from cards. Across `[genui]` repair turns, it preserves the previous turn’s suggestions and dismissal state unless the repaired card requires input.

## How suggestions are generated

When you start or reopen an interactive session, the plugin adds a short instruction via `appendSystemPrompt` asking the model to end its reply with a `next-replies` code block in your language. The block is hidden in agent chats during streaming and once completed with valid suggestions. The model may skip suggestions when there is no clear next step. No extra model calls or external network requests are made.

## Privacy and permissions

The plugin uses `workspace.read` to read recent messages in the current conversation and re-verifies agent access before pushing suggestions. It skips archived sessions, background tasks, subagents, and sessions delegated by `paseo-bots`. It deduplicates suggestions and filters out control characters, items longer than 120 characters, common credential patterns, and destructive shell commands.

Requires Paseo 0.23.2 or later and an agent provider that supports `appendSystemPrompt`.
