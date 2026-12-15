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

export interface MinimalResponse {
  ok(): boolean;
  status(): number;
}

export interface MinimalPage {
  goto(
    url: string,
    options?: {waitUntil?: 'load' | 'domcontentloaded' | 'networkidle'},
  ): Promise<MinimalResponse | null>;
  setContent(html: string, options?: {waitUntil?: 'load'}): Promise<void>;
  setViewportSize(size: {width: number; height: number}): Promise<void>;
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
  newPage(options?: {viewport?: {width: number; height: number}}): Promise<MinimalPage>;
  close(): Promise<void>;
}

interface PlaywrightModule {
  chromium: {
    launch(options?: {channel?: string}): Promise<MinimalBrowser>;
  };
}

export interface ApcCapture {
  base64: string;
  apc: AnnotatedPageContent;
  domSnapshot: DOMSnapshot;
  dom: DOMSnapshotIndex;
}

function resolvePlaywright(): PlaywrightModule {
  const candidates = [
    createRequire(import.meta.url),
    createRequire(path.resolve(process.cwd(), 'package.json')),
  ];
  for (const req of candidates) {
    try {
      return req('playwright') as PlaywrightModule;
    } catch {
      // Try next resolution base
    }
  }
  throw new Error(
    'Could not resolve "playwright". Install Playwright (or run from the repository root) and run `npx playwright install chromium`.',
  );
}

export async function launchChromium(): Promise<MinimalBrowser> {
  const pw = resolvePlaywright();
  return pw.chromium.launch({channel: 'chromium'});
}

export async function gotoUrl(page: MinimalPage, url: string): Promise<void> {
  const response = await page.goto(url, {waitUntil: 'load'});
  if (!response || !response.ok()) {
    throw new Error(`HTTP error! status: ${response ? response.status() : 'unknown'} when fetching ${url}`);
  }
}

/**
 * Flush pending layout/paint work after DOM updates or `load` so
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

export async function captureApc(
  page: MinimalPage,
  client: MinimalCdpSession,
  includeActionableInformation = true,
): Promise<ApcCapture> {
  await client.send('Page.enable');
  await settleFrame(page);
  const [{content}, domSnapshot] = await Promise.all([
    client.send('Page.getAnnotatedPageContent', {includeActionableInformation}),
    client.send('DOMSnapshot.captureSnapshot', {computedStyles: []}),
  ]);
  return {
    base64: content,
    apc: decodeAnnotatedPageContent(content),
    domSnapshot,
    dom: indexDomSnapshot(domSnapshot),
  };
}

function isButtonControl(node: ContentNode): boolean {
  const attrs = node.contentAttributes;
  if (attrs?.contentData.case !== 'formControlData') return false;
  const type = attrs.contentData.value.formControlType;
  return (
    type === FormControlType.BUTTON_BUTTON ||
    type === FormControlType.BUTTON_SUBMIT ||
    type === FormControlType.BUTTON_RESET
  );
}

/**
 * Extract label text for a node, skipping embedded input/select `FORM_CONTROL`
 * subtrees so `<label>Name <input value="Alice"></label>` yields `"Name"`
 * rather than `"Name Alice"`, while preserving button text when `node` is a button.
 */
export function extractLabelText(node: ContentNode): string {
  const parts: string[] = [];
  function collect(n: ContentNode, isRoot: boolean): void {
    const attrs = n.contentAttributes;
    if (attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_FORM_CONTROL) {
      if (!isRoot || !isButtonControl(n)) return;
    }
    if (attrs?.contentData.case === 'textData' && attrs.contentData.value.textContent) {
      parts.push(attrs.contentData.value.textContent);
    }
    for (const child of n.childrenNodes || []) {
      collect(child, false);
    }
  }
  collect(node, true);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/**
 * Index `labelForDomNodeId` -> label text scoped by document (`${frameToken}:${domNodeId}`),
 * preventing `commonAncestorDomNodeId` collisions across iframes.
 */
export function collectScopedLabels(
  root: ContentNode | undefined,
  initialFrameToken: string,
  map = new Map<string, string>(),
): Map<string, string> {
  if (!root) return map;
  function walk(node: ContentNode, frameToken: string): void {
    const attrs = node.contentAttributes;
    let currentFrame = frameToken;
    if (
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME &&
      attrs.contentData.case === 'iframeData' &&
      attrs.contentData.value.data.case === 'frameData'
    ) {
      currentFrame = attrs.contentData.value.data.value.documentIdentifier?.serializedToken || currentFrame;
    }
    if (attrs?.labelForDomNodeId) {
      const text = (attrs.label || extractLabelText(node)).replace(/\s+/g, ' ').trim();
      if (text) map.set(`${currentFrame}:${attrs.labelForDomNodeId}`, text);
    }
    for (const child of node.childrenNodes || []) {
      walk(child, currentFrame);
    }
  }
  walk(root, initialFrameToken);
  return map;
}
