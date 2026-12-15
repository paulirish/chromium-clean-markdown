# `chromium-annotated-page-content` Examples

Runnable examples dogfooding `chromium-annotated-page-content` with Playwright Chromium + CDP (`Page.getAnnotatedPageContent` and `DOMSnapshot.captureSnapshot`):

```bash
# 1. Filter reachable controls vs :hover-only, pointer-events:none, occluded, and clipped traps
node packages/apc/examples/actionable-elements.ts           # built-in matrix (or pass <url>, --json, --include-blocked)

# 2. Token-budgeted agent snapshot + turn-to-turn diff (modals pinned first, nav/ads pruned)
node packages/apc/examples/agent-snapshot-diff.ts         # built-in 3-turn modal demo (or pass <url>)

# 3. Layout-aware PR regression diff (ignores wrapper/copy churn; catches lost tabbability/visibility)
node packages/apc/examples/semantic-diff.ts --fail-on-regression  # or pass <baselineUrl> <candidateUrl>

# 4. Layout-aware E2E test suite (also run by `pnpm test` / `pnpm run preflight`)
node --test packages/apc/examples/e2e-regression.test.ts
```
