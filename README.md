# chromium-clean-markdown monorepo

Packages in this pnpm workspace:

- [`packages/apc`](./packages/apc) — **`chromium-annotated-page-content`**: Single-source-of-truth decoder, TypeScript proto bindings (`common_quality_data.proto`), landmark/text tree helpers, and `DOMSnapshot` node correlation for Chromium's `Page.getAnnotatedPageContent`.
- [`packages/chromium-clean-markdown`](./packages/chromium-clean-markdown) — **`chromium-clean-markdown`**: CLI and library that distills web pages into clean, noise-free GFM Markdown using `chromium-annotated-page-content`.

## Workspace commands

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
pnpm run preflight
pnpm run update-proto
```

## Publishing

Tags drive [`.github/workflows/publish.yml`](./.github/workflows/publish.yml):
- `apc-v*` publishes `chromium-annotated-page-content`
- `v*` publishes `chromium-clean-markdown` (publish `apc-v*` first if `chromium-clean-markdown` depends on a newly bumped version)
