# chromium-annotated-page-content

Decode, query, and correlate Chromium's `AnnotatedPageContent` (`APC`) protobuf from CDP's [`Page.getAnnotatedPageContent`](https://chromedevtools.github.io/devtools-protocol/tot/Page/#method-getAnnotatedPageContent) — with typed TypeScript bindings generated directly from Chromium's [`common_quality_data.proto`](https://source.chromium.org/chromium/chromium/src/+/main:components/optimization_guide/proto/features/common_quality_data.proto) and generic `DOMSnapshot` node correlation.

## Install

```bash
npm install chromium-annotated-page-content
```

Works across Node.js, Chrome extensions (`chrome.debugger`), browsers, Deno, and Bun (no Node-only built-ins).

## Usage

### Decode `Page.getAnnotatedPageContent`

```ts
import {
  AnnotatedRole,
  decodeAnnotatedPageContent,
  extractAllText,
  findContentRoot,
  findNodesByRole,
} from 'chromium-annotated-page-content';

// `includeActionableInformation` defaults to true; pass it explicitly if you want geometry/InteractionInfo guarantees
const {content} = await client.send('Page.getAnnotatedPageContent', {
  includeActionableInformation: true,
});
const apc = decodeAnnotatedPageContent(content);

// Isolate the dominant <main> / <article> landmark (when >= 50% of page text)
const primaryRoot = apc.rootNode ? findContentRoot(apc.rootNode) : undefined;
const text = primaryRoot ? extractAllText(primaryRoot) : '';

// Inspect interactive elements, geometry, forms, ads, etc.
const mains = apc.rootNode ? findNodesByRole(apc.rootNode, AnnotatedRole.MAIN) : [];
```

### Correlate APC nodes with `DOMSnapshot.captureSnapshot`

Blink's `AnnotatedPageContent` collapses raw tag names for some elements (such as `<pre>`, `<code>`, `<blockquote>`) and exposes `commonAncestorDomNodeId`. `indexDomSnapshot()` resolves `DOMSnapshot` parallel arrays into a traversable node index:

```ts
import {
  decodeAnnotatedPageContent,
  indexDomSnapshot,
} from 'chromium-annotated-page-content';

const [{content}, domSnapshot] = await Promise.all([
  client.send('Page.getAnnotatedPageContent'),
  client.send('DOMSnapshot.captureSnapshot', {computedStyles: []}),
]);

const apc = decodeAnnotatedPageContent(content);
const dom = indexDomSnapshot(domSnapshot);

const codeParent = dom.closest(someContentNode, 'pre');
const languageClass = dom.getForContentNode(someContentNode)?.getAttribute('class');
```

### Full `common_quality_data.proto` schema (`./proto`)

The main entry point re-exports `AnnotatedPageContent` schemas, enums, and types. To access every message in `common_quality_data.proto` (`PageContext`, `AXTreeUpdate`, `Tab`, `SiteEngagement`, etc.), import from the `./proto` subpath:

```ts
import {PageContextSchema, AXTreeUpdateSchema} from 'chromium-annotated-page-content/proto';
```

## Examples

See [examples/README.md](https://github.com/paulirish/chromium-clean-markdown/blob/main/packages/apc/examples/README.md) for runnable scripts covering actionable-element filtering, token-budgeted agent snapshots + diffs, semantic PR diffs, and layout-aware E2E tests.

## Updating Proto Definitions

See [updating.md](https://github.com/paulirish/chromium-clean-markdown/blob/main/packages/apc/updating.md) for syncing `common_quality_data.proto` from Chromium `main` and regenerating the `@bufbuild/protobuf` TypeScript bindings.
