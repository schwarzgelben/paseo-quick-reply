# Paseo Quick Reply

A zero-runtime-dependency [Paseo](https://paseo.sh) plugin that suggests 1-3 follow-up replies above the composer after each completed turn.

![Quick Reply preview](assets/screenshot.png)

## Features

- **Zero extra API calls**: uses Paseo's `appendSystemPrompt` hook on interactive sessions so the active model emits a hidden trailing `next-replies` fenced block directly in its reply.
- **Native hidden rendering**: registers a `next-replies` code block renderer (`addCodeBlockRenderer`) that hides the block during streaming and after completion without altering Paseo's Markdown renderer.
- **Click-to-switch, Shift+click / long-press multi-select & Tab cycling**: click or tap any chip to fill and focus the composer while keeping the suggestion bar open with active highlighting; hold `Shift` while clicking (or long-press on mobile and desktop) to toggle multiple suggestions joined on separate lines in selection order (with order badges); press `Tab` to cycle through suggestions when the composer is empty or holds a single selected suggestion (rebindable via Settings -> Shortcuts).
- **Session status indicator**: displays a small green dot at the top-right edge above the composer (steady when attached, pulsing while the agent is running).
- **Safe filtering**: CommonMark-aware trailing fence parser strips bullets/quotes, deduplicates, caps at 3 items / 120 chars, and filters out secret-like tokens and destructive shell commands.

## Installation

From npm:

```sh
paseo plugin install npm:paseo-quick-reply
```

From GitHub:

```sh
paseo plugin install git:schwarzgelben/paseo-quick-reply
```

From a local directory:

```sh
paseo plugin install /path/to/paseo-quick-reply
```

After editing locally, reload with:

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
- `npm test`: runs `node --test extract.test.mjs selection.test.mjs server.test.mjs`

## License

[MIT](LICENSE)
