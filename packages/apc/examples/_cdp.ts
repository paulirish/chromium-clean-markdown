import {createRequire} from 'node:module';
import path from 'node:path';
import type {Protocol} from 'devtools-protocol';
import {
  ContentAttributeType,
  FormControlType,
  decodeAnnotatedPageContent,
  indexDomSnapshot,
} from 'chromium-annotated-page-content';
import type {AnnotatedPageContent, ContentNode, DOMSnapshot, DOMSnapshotIndex} from 'chromium-annotated-page-content';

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
  send(method: 'Page.getAnnotatedPageContent', params?: Protocol.Page.GetAnnotatedPageContentRequest): Promise<Protocol.Page.GetAnnotatedPageContentResponse>;
  send(method: 'DOMSnapshot.captureSnapshot', params: Protocol.DOMSnapshot.CaptureSnapshotRequest): Promise<DOMSnapshot>;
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
  for (const base of [import.meta.url, path.resolve(process.cwd(), 'package.json')]) {
    try {
      const pw = createRequire(base)('playwright') as {chromium: {launch(opts?: {channel?: string}): Promise<MinimalBrowser>}};
      return await pw.chromium.launch({channel: 'chromium'});
    } catch {
      // Try next resolution base
    }
  }
  throw new Error('Could not resolve "playwright". Run from repo root or install playwright + chromium.');
}

export async function gotoUrl(page: MinimalPage, url: string): Promise<void> {
  const res = await page.goto(url, {waitUntil: 'load'});
  if (!res || !res.ok()) throw new Error(`HTTP ${res ? res.status() : 'unknown'} for ${url}`);
}

export async function captureApc(page: MinimalPage, client: MinimalCdpSession): Promise<ApcCapture> {
  await client.send('Page.enable');
  await page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => setTimeout(r, 0))));
  const [{content}, domSnapshot] = await Promise.all([
    client.send('Page.getAnnotatedPageContent', {includeActionableInformation: true}),
    client.send('DOMSnapshot.captureSnapshot', {computedStyles: []}),
  ]);
  return {apc: decodeAnnotatedPageContent(content), dom: indexDomSnapshot(domSnapshot)};
}

export function extractLabelText(node: ContentNode): string {
  const parts: string[] = [];
  const visit = (n: ContentNode, isRoot: boolean): void => {
    const attrs = n.contentAttributes;
    if (attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_FORM_CONTROL) {
      const ft = attrs.contentData.case === 'formControlData' ? attrs.contentData.value.formControlType : undefined;
      const isBtn = ft === FormControlType.BUTTON_BUTTON || ft === FormControlType.BUTTON_SUBMIT || ft === FormControlType.BUTTON_RESET;
      if (!isRoot || !isBtn) return;
    }
    if (attrs?.contentData.case === 'textData' && attrs.contentData.value.textContent) parts.push(attrs.contentData.value.textContent);
    for (const child of n.childrenNodes || []) visit(child, false);
  };
  visit(node, true);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

/** Traverse APC depth-first tracking per-document `frameToken`; return `false` from `visit` to prune subtree. */
export function walkApc(
  root: ContentNode | undefined,
  initialFrameToken: string,
  visit: (node: ContentNode, frameToken: string, focusedDomId: number, path: string) => boolean | void,
  initialFocusedDomId = 0,
): void {
  if (!root) return;
  const walk = (n: ContentNode, frameToken: string, focusedId: number, p: string): void => {
    const attrs = n.contentAttributes;
    let nextFrame = frameToken;
    let nextFocused = focusedId;
    if (attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME) {
      if (attrs.contentData.case !== 'iframeData' || attrs.contentData.value.data.case !== 'frameData') return;
      const fd = attrs.contentData.value.data.value;
      nextFrame = fd.documentIdentifier?.serializedToken || frameToken;
      nextFocused = fd.frameInteractionInfo?.focusedNodeId || 0;
    }
    if (visit(n, nextFrame, nextFocused, p) === false) return;
    const kids = n.childrenNodes || [];
    for (let i = 0; i < kids.length; i++) walk(kids[i], nextFrame, nextFocused, `${p}/${i}:${kids[i].contentAttributes?.attributeType ?? 0}`);
  };
  walk(root, initialFrameToken, initialFocusedDomId, '0');
}

export function collectScopedLabels(root: ContentNode | undefined, mainFrameToken: string, map = new Map<string, string>()): Map<string, string> {
  walkApc(root, mainFrameToken, (node, frameToken) => {
    const attrs = node.contentAttributes;
    if (attrs?.labelForDomNodeId) {
      const text = (attrs.label || extractLabelText(node)).trim();
      if (text) map.set(`${frameToken}:${attrs.labelForDomNodeId}`, text);
    }
  });
  return map;
}
