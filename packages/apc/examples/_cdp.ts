import {createRequire} from 'node:module';
import path from 'node:path';
import type {Protocol} from 'devtools-protocol';
import {
  ContentAttributeType,
  FormControlType,
  decodeAnnotatedPageContent,
  indexDomSnapshot,
} from 'chromium-annotated-page-content';
import type {
  AnnotatedPageContent,
  ContentNode,
  DOMSnapshot,
  DOMSnapshotIndex,
} from 'chromium-annotated-page-content';

export interface MinimalPage {
  goto(url: string, opts?: {waitUntil?: 'load'}): Promise<{ok(): boolean; status(): number} | null>;
  setContent(html: string, opts?: {waitUntil?: 'load'}): Promise<void>;
  evaluate<T>(fn: () => T | Promise<T>): Promise<T>;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  context(): {newCDPSession(page: MinimalPage): Promise<MinimalCdpSession>};
}

export interface MinimalCdpSession {
  send(method: 'Page.enable'): Promise<void>;
  send(
    method: 'Page.getAnnotatedPageContent',
    params?: Protocol.Page.GetAnnotatedPageContentRequest,
  ): Promise<Protocol.Page.GetAnnotatedPageContentResponse>;
  send(
    method: 'DOMSnapshot.captureSnapshot',
    params: Protocol.DOMSnapshot.CaptureSnapshotRequest,
  ): Promise<DOMSnapshot>;
  send(method: 'Accessibility.getFullAXTree'): Promise<Protocol.Accessibility.GetFullAXTreeResponse>;
}

interface MinimalBrowser {
  newPage(opts?: {viewport?: {width: number; height: number}}): Promise<MinimalPage>;
  close(): Promise<void>;
}

export interface ApcCapture {
  apc: AnnotatedPageContent;
  dom: DOMSnapshotIndex;
}

export async function launchChromium(): Promise<MinimalBrowser> {
  // Resolve Playwright relative to this module first so scripts work from any CWD,
  // with fallback to the user's current project root.
  for (const base of [import.meta.url, path.resolve(process.cwd(), 'package.json')]) {
    try {
      const req = createRequire(base);
      const pw = req('playwright') as {
        chromium: {launch(opts?: {channel?: string}): Promise<MinimalBrowser>};
      };
      return await pw.chromium.launch({channel: 'chromium'});
    } catch {
      // Try next resolution base
    }
  }
  throw new Error('Could not resolve "playwright". Run from repo root or install Playwright + Chromium.');
}

export async function gotoUrl(page: MinimalPage, url: string): Promise<void> {
  const response = await page.goto(url, {waitUntil: 'load'});
  if (!response || !response.ok()) {
    throw new Error(`HTTP ${response ? response.status() : 'unknown'} when fetching ${url}`);
  }
}

/**
 * Flush any pending lifecycle/layout work after `load` or DOM interaction so
 * `Page.getAnnotatedPageContent` unlocks `<details>` / `hidden="until-found"`
 * synchronously instead of deferring past `DidFinishPostLifecycleSteps`.
 */
export async function settleFrame(page: MinimalPage): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>(resolve => {
        requestAnimationFrame(() => setTimeout(() => resolve(), 0));
      }),
  );
}

/**
 * Capture `AnnotatedPageContent` (with actionability signals enabled) and
 * `DOMSnapshot` together with zero DOM mutation.
 */
export async function captureApc(page: MinimalPage, client: MinimalCdpSession): Promise<ApcCapture> {
  await client.send('Page.enable');
  await settleFrame(page);

  const [{content}, domSnapshot] = await Promise.all([
    client.send('Page.getAnnotatedPageContent', {includeActionableInformation: true}),
    client.send('DOMSnapshot.captureSnapshot', {computedStyles: []}),
  ]);

  return {
    apc: decodeAnnotatedPageContent(content),
    dom: indexDomSnapshot(domSnapshot),
  };
}

function isButtonControl(node: ContentNode): boolean {
  const attrs = node.contentAttributes;
  if (attrs?.contentData.case !== 'formControlData') return false;
  const controlType = attrs.contentData.value.formControlType;
  return (
    controlType === FormControlType.BUTTON_BUTTON ||
    controlType === FormControlType.BUTTON_SUBMIT ||
    controlType === FormControlType.BUTTON_RESET
  );
}

/**
 * Extract readable label text for a node while skipping embedded input/select
 * shadow-DOM text (so `<label>Name <input value="Alice"></label>` yields
 * `"Name"` rather than `"Name Alice"`), yet keeping `<button>` label text.
 */
export function extractLabelText(node: ContentNode): string {
  const parts: string[] = [];

  function collect(current: ContentNode, isRoot: boolean): void {
    const attrs = current.contentAttributes;
    if (attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_FORM_CONTROL) {
      if (!isRoot || !isButtonControl(current)) return;
    }
    if (attrs?.contentData.case === 'textData' && attrs.contentData.value.textContent) {
      parts.push(attrs.contentData.value.textContent);
    }
    for (const child of current.childrenNodes || []) {
      collect(child, false);
    }
  }

  collect(node, true);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/**
 * Depth-first APC walker that updates `frameToken` and `focusedDomId` across
 * same-site `CONTENT_ATTRIBUTE_IFRAME` boundaries and stops at redacted iframes.
 * Returning `false` from `visit` prunes that subtree.
 */
export function walkApc(
  root: ContentNode | undefined,
  initialFrameToken: string,
  visit: (node: ContentNode, frameToken: string, focusedDomId: number, pathKey: string) => boolean | void,
  initialFocusedDomId = 0,
): void {
  if (!root) return;

  function walk(
    node: ContentNode,
    frameToken: string,
    focusedDomId: number,
    pathKey: string,
  ): void {
    const attrs = node.contentAttributes;
    let nextFrameToken = frameToken;
    let nextFocusedDomId = focusedDomId;

    if (attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME) {
      // Cross-site / cross-origin redacted iframes have no `frameData` tree to walk
      if (attrs.contentData.case !== 'iframeData' || attrs.contentData.value.data.case !== 'frameData') {
        return;
      }
      const frameData = attrs.contentData.value.data.value;
      nextFrameToken = frameData.documentIdentifier?.serializedToken || frameToken;
      nextFocusedDomId = frameData.frameInteractionInfo?.focusedNodeId || 0;
    }

    if (visit(node, nextFrameToken, nextFocusedDomId, pathKey) === false) {
      return;
    }

    const children = node.childrenNodes || [];
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const childType = child.contentAttributes?.attributeType ?? 0;
      walk(child, nextFrameToken, nextFocusedDomId, `${pathKey}/${i}:${childType}`);
    }
  }

  walk(root, initialFrameToken, initialFocusedDomId, '0');
}

/**
 * Index Blink's `<label for>` associations (`labelForDomNodeId`) keyed per
 * document (`${frameToken}:${domNodeId}`), avoiding DOM ID collisions across iframes.
 */
export function collectScopedLabels(
  root: ContentNode | undefined,
  mainFrameToken: string,
  map = new Map<string, string>(),
): Map<string, string> {
  walkApc(root, mainFrameToken, (node, frameToken) => {
    const attrs = node.contentAttributes;
    if (attrs?.labelForDomNodeId) {
      const text = (attrs.label || extractLabelText(node)).trim();
      if (text) {
        map.set(`${frameToken}:${attrs.labelForDomNodeId}`, text);
      }
    }
  });
  return map;
}
