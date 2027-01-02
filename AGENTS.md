# AGENTS.md

## Testing Policy

- All additions, modifications, and reviews of tests MUST strictly follow [TESTS.md](./TESTS.md).
- Read [TESTS.md](./TESTS.md) before writing, editing, or reviewing any test file.
- Do not leak test-only exports into production public APIs.

## Verification

Run the full check suite before completing changes:

```bash
npm run check
```

(`npm run typecheck`, `npm test`, and `npm run verify:pkg`)
