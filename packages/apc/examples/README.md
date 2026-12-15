# `chromium-annotated-page-content` Examples

Runnable examples that dogfood `chromium-annotated-page-content` with Playwright Chromium + CDP (`Page.getAnnotatedPageContent` and `DOMSnapshot.captureSnapshot`).

Run from the repository root (after `pnpm run build`):

## 1. Actionable Elements Filter (`actionable-elements.ts`)
Separates truly reachable controls from disabled, `pointer-events: none`, `cursor: not-allowed`, `overflow: hidden` clipped (`VISUALLY_UNREACHABLE`), same-frame occluded (`documentScopedZOrder`), and `:hover`-only traps—while resolving wrapped/explicit `<label>`s and surfacing `RedactionDecision` (and `RangeData` on Chrome builds that populate it).

```bash
# Built-in tricky controls matrix demo
node packages/apc/examples/actionable-elements.ts

# Filter any live URL to reachable actionable controls as JSON
node packages/apc/examples/actionable-elements.ts https://example.com --json

# Include hoverOnly and blocked controls when inspecting a URL
node packages/apc/examples/actionable-elements.ts https://example.com --include-blocked
```

## 2. Token-Budgeted Agent Snapshot & Turn Diff (`agent-snapshot-diff.ts`)
Compacts APC into a numbered prompt tree, pins open modals/popups (`DIALOG_MODAL`, `PopupWindow`) first, isolates the primary content root via `findContentRoot()` (and strips `NAV`/`FOOTER`/`isAdRelated`), compares byte size against raw HTML and `Accessibility.getFullAXTree`, and emits turn-to-turn `+ / ~ / -` diffs keyed by `documentIdentifier + commonAncestorDomNodeId`.

```bash
# Built-in 3-turn interactive modal & form demo
node packages/apc/examples/agent-snapshot-diff.ts

# Single-page compact snapshot on any URL
node packages/apc/examples/agent-snapshot-diff.ts https://example.com
```

## 3. Layout-Aware Semantic & Actionability Diff (`semantic-diff.ts`)
Compares a baseline vs. candidate capture anchored by `data-testid`/`id`/field name/href or structural signature—ignoring `<div>` wrapper, utility-class, and prose churn while flagging lost landmarks/headings, dropped `isTabbable`/`isDisabled` contracts, lost labels, `InteractionDisabledReason` regressions, and tab-order shifts.

```bash
# Built-in demo (Tailwind wrapper refactor + copy edit + real regressions caught)
node packages/apc/examples/semantic-diff.ts --fail-on-regression

# Compare two URLs, base64 .b64 files, or { "content": "<base64>", "domSnapshot"?: ... } JSON files
node packages/apc/examples/semantic-diff.ts --baseline https://example.com --candidate https://example.com
```

## 4. Layout-Aware E2E Regression Test (`e2e-regression.test.ts`)
A runnable `node:test` suite (also run by `pnpm test` / `pnpm run preflight`) showing wrapper-resilient assertions for primary content extraction (`findContentRoot`, `CONTENT_HIDDEN`), CTA visibility/tabbability, `RedactionDecision` privacy checks, `ARIA_EXPANDED_*` state transitions, and background inertness (`POINTER_EVENTS_NONE`) under `showModal()`.

```bash
node --test packages/apc/examples/e2e-regression.test.ts
```

Pass `--help` to any CLI example for full options.
