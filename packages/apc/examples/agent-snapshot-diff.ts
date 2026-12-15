import {
  AnnotatedRole,
  ClickabilityReason,
  CoarseAutofillFieldType,
  ContentAttributeType,
  FormControlType,
  InteractionDisabledReason,
  RedactionDecision,
  extractAllText,
  findContentRoot,
} from 'chromium-annotated-page-content';
import type {
  AnnotatedPageContent,
  ContentNode,
  DOMSnapshotIndex,
} from 'chromium-annotated-page-content';
import {captureApc, collectScopedLabels, gotoUrl, launchChromium} from './_cdp.ts';
import type {ApcCapture} from './_cdp.ts';

interface SnapshotEntry {
  key: string;
  refId: number;
  tag: string;
  section: 'modal' | 'main' | 'aside';
  text: string;
  signature: string;
  line: string;
}

interface CompactSnapshot {
  title: string;
  url: string;
  entries: SnapshotEntry[];
  byKey: Map<string, SnapshotEntry>;
  rendered: string;
  approxTokens: number;
}

const CLICKABLE_REASONS = new Set<ClickabilityReason>([
  ClickabilityReason.CLICKABLE_CONTROL,
  ClickabilityReason.CLICK_HANDLER,
  ClickabilityReason.MOUSE_CLICK,
  ClickabilityReason.KEY_EVENTS,
  ClickabilityReason.EDITABLE,
  ClickabilityReason.CURSOR_POINTER,
  ClickabilityReason.ARIA_ROLE,
  ClickabilityReason.ARIA_HAS_POPUP,
  ClickabilityReason.ARIA_EXPANDED_TRUE,
  ClickabilityReason.ARIA_EXPANDED_FALSE,
  ClickabilityReason.ARIA_TOGGLE,
  ClickabilityReason.ARIA_SELECTABLE,
  ClickabilityReason.TAB_INDEX,
  ClickabilityReason.AUTOCOMPLETE,
]);

function controlTypeLabel(type: FormControlType): string {
  return (FormControlType[type] || 'UNKNOWN').toLowerCase();
}

function autofillHintLabel(types: readonly CoarseAutofillFieldType[]): string {
  const interesting = types.filter(t => t !== CoarseAutofillFieldType.UNSUPPORTED);
  if (interesting.length === 0) return '';
  return interesting.map(t => (CoarseAutofillFieldType[t] || String(t)).toLowerCase()).join(',');
}

function directText(node: ContentNode): string {
  const attrs = node.contentAttributes;
  if (attrs?.contentData.case === 'textData') {
    return attrs.contentData.value.textContent.replace(/\s+/g, ' ').trim();
  }
  return extractAllText(node).replace(/\s+/g, ' ').trim();
}

interface ModalNodeRef {
  node: ContentNode;
  frameToken: string;
}

function collectModals(
  node: ContentNode,
  frameToken: string,
  out: ModalNodeRef[] = [],
): ModalNodeRef[] {
  const attrs = node.contentAttributes;
  let currentFrame = frameToken;
  if (
    attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME &&
    attrs.contentData.case === 'iframeData' &&
    attrs.contentData.value.data.case === 'frameData'
  ) {
    currentFrame =
      attrs.contentData.value.data.value.documentIdentifier?.serializedToken || currentFrame;
  }

  const type = attrs?.attributeType;
  if (
    type === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL ||
    type === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODELESS
  ) {
    out.push({node, frameToken: currentFrame});
    return out;
  }

  for (const child of node.childrenNodes || []) {
    collectModals(child, currentFrame, out);
  }
  return out;
}

function buildEntry(
  node: ContentNode,
  frameToken: string,
  section: 'modal' | 'main' | 'aside',
  dom: DOMSnapshotIndex,
  refCounter: {value: number},
  focusedDomId: number,
  labelsByTargetKey: Map<string, string>,
  insideTextBlock: boolean,
  insideConsumedLabel: boolean,
  pathKey: string,
): SnapshotEntry | null {
  const attrs = node.contentAttributes;
  if (!attrs) return null;

  const type = attrs.attributeType;
  if (
    type === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL ||
    type === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODELESS ||
    type === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME
  ) {
    return null;
  }

  const ii = attrs.interactionInfo;
  const fc = attrs.contentData.case === 'formControlData' ? attrs.contentData.value : undefined;
  const anchor = attrs.contentData.case === 'anchorData' ? attrs.contentData.value : undefined;
  const isHeading = type === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING;
  const isParagraph = type === ContentAttributeType.CONTENT_ATTRIBUTE_PARAGRAPH;
  const isLeafText = type === ContentAttributeType.CONTENT_ATTRIBUTE_TEXT;

  const isActionable = Boolean(
    fc ||
      anchor ||
      ii?.isTabbable ||
      ii?.isFocusable ||
      ii?.clickabilityReasons?.some(r => CLICKABLE_REASONS.has(r)),
  );

  // Avoid duplicating plain #text lines already summarized by an enclosing paragraph/heading/label,
  // while still allowing nested links, buttons, and controls inside <p>/<h1-h6>/<label>.
  const isStandaloneText =
    isParagraph || isHeading || (isLeafText && !insideTextBlock && !insideConsumedLabel);

  if (!isActionable && !isStandaloneText) return null;

  const domId = attrs.commonAncestorDomNodeId;
  const associatedLabel = domId ? labelsByTargetKey.get(`${frameToken}:${domId}`) : undefined;
  const label = (
    attrs.label ||
    associatedLabel ||
    directText(node) ||
    fc?.placeholder ||
    fc?.fieldName ||
    ''
  )
    .replace(/\s+/g, ' ')
    .trim();
  if (!label && !fc) return null;

  const domTag = dom.getForContentNode(node)?.nodeName.toLowerCase() || 'node';
  const key = domId ? `${frameToken}:${domId}` : `${frameToken}:path:${pathKey}`;
  const refId = ++refCounter.value;

  const tags: string[] = [];
  if (section === 'modal') tags.push('MODAL');
  if (isHeading) tags.push('heading');
  if (fc) {
    tags.push(`input:${controlTypeLabel(fc.formControlType)}`);
    const af = autofillHintLabel(fc.coarseAutofillFieldType);
    if (af) tags.push(`autofill:${af}`);
    if (fc.isRequired) tags.push('required');
    if (fc.fieldValue) tags.push(`val=${JSON.stringify(fc.fieldValue)}`);
  } else if (anchor) {
    tags.push('link');
  } else if (isActionable) {
    tags.push(ii?.isTabbable ? 'button' : 'clickable-non-tabbable');
  }

  if (ii?.clickabilityReasons?.includes(ClickabilityReason.ARIA_EXPANDED_TRUE)) {
    tags.push('expanded=true');
  } else if (ii?.clickabilityReasons?.includes(ClickabilityReason.ARIA_EXPANDED_FALSE)) {
    tags.push('expanded=false');
  }

  if (ii?.isDisabled || (ii?.interactionDisabledReasons?.length ?? 0) > 0) {
    const reasons = (ii?.interactionDisabledReasons || [])
      .map(r => (InteractionDisabledReason[r] || String(r)).toLowerCase())
      .filter(Boolean);
    if (reasons.length > 0) tags.push(`disabled:${reasons.join(',')}`);
  }

  if (attrs.redactionDecision !== RedactionDecision.NO_REDACTION_NECESSARY) {
    const rd = RedactionDecision[attrs.redactionDecision] || '';
    if (rd.startsWith('REDACTED_')) tags.push(rd.toLowerCase());
  }

  if (attrs.annotatedRoles?.includes(AnnotatedRole.CONTENT_HIDDEN)) tags.push('hidden-accordion');
  if (domId && focusedDomId && domId === focusedDomId) tags.push('FOCUSED');

  const meta = tags.length > 0 ? `[${tags.join(' ')}] ` : '';
  const href = anchor?.url ? ` -> ${anchor.url}` : '';
  const text = label.length > 100 ? `${label.slice(0, 97)}...` : label;
  const line = `[#${refId}] ${meta}"${text}"${href} (${domTag})`;
  const signature = `${section}|${tags.join(',')}|${text}|${href}`;

  return {key, refId, tag: domTag, section, text, signature, line};
}

function compactApcSnapshot(apc: AnnotatedPageContent, dom: DOMSnapshotIndex): CompactSnapshot {
  const entries: SnapshotEntry[] = [];
  const byKey = new Map<string, SnapshotEntry>();
  const visitedKeys = new Set<string>();
  const visitedModalNodes = new Set<ContentNode>();
  const refCounter = {value: 0};

  const mainFrameToken = apc.mainFrameData?.documentIdentifier?.serializedToken || 'main';
  const mainFocusedDomId = apc.pageInteractionInfo?.focusedNodeId || 0;
  const selectionText = apc.mainFrameData?.frameInteractionInfo?.selection?.selectedText || '';

  const labelsByTargetKey = collectScopedLabels(apc.rootNode, mainFrameToken);
  collectScopedLabels(apc.popupWindow?.rootNode, mainFrameToken, labelsByTargetKey);

  function walk(
    node: ContentNode,
    frameToken: string,
    focusedDomId: number,
    section: 'modal' | 'main' | 'aside',
    insideTextBlock: boolean,
    insideConsumedLabel: boolean,
    pathKey: string,
    skipVisitedModals: boolean,
  ): void {
    if (skipVisitedModals && visitedModalNodes.has(node)) return;
    if (!skipVisitedModals) visitedModalNodes.add(node);

    const attrs = node.contentAttributes;
    if (attrs?.isAdRelated) return;

    const roles = attrs?.annotatedRoles || [];
    if (roles.includes(AnnotatedRole.NAV) || roles.includes(AnnotatedRole.FOOTER)) return;

    let currentFrame = frameToken;
    let currentFocusedDomId = focusedDomId;
    let currentSection = section;

    if (
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME &&
      attrs.contentData.case === 'iframeData' &&
      attrs.contentData.value.data.case === 'frameData'
    ) {
      const fd = attrs.contentData.value.data.value;
      currentFrame = fd.documentIdentifier?.serializedToken || currentFrame;
      currentFocusedDomId = fd.frameInteractionInfo?.focusedNodeId || 0;
    }

    if (
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL ||
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODELESS
    ) {
      currentSection = 'modal';
    } else if (roles.includes(AnnotatedRole.ASIDE) && currentSection === 'main') {
      currentSection = 'aside';
    }

    const entry = buildEntry(
      node,
      currentFrame,
      currentSection,
      dom,
      refCounter,
      currentFocusedDomId,
      labelsByTargetKey,
      insideTextBlock,
      insideConsumedLabel,
      pathKey,
    );

    if (entry && !visitedKeys.has(entry.key)) {
      visitedKeys.add(entry.key);
      entries.push(entry);
      byKey.set(entry.key, entry);
      // Do not walk shadow-DOM children inside form controls or links
      if (
        attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_FORM_CONTROL ||
        attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_ANCHOR
      ) {
        return;
      }
    }

    const nextInsideTextBlock =
      insideTextBlock ||
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_PARAGRAPH ||
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING;
    const nextInsideLabel = insideConsumedLabel || Boolean(attrs?.labelForDomNodeId);

    const children = node.childrenNodes || [];
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const childType = child.contentAttributes?.attributeType ?? 0;
      walk(
        child,
        currentFrame,
        currentFocusedDomId,
        currentSection,
        nextInsideTextBlock,
        nextInsideLabel,
        `${pathKey}/${i}:${childType}`,
        skipVisitedModals,
      );
    }
  }

  // 1. Pin open popups / dialogs first so modal controls are never truncated
  if (apc.popupWindow?.rootNode) {
    walk(apc.popupWindow.rootNode, mainFrameToken, mainFocusedDomId, 'modal', false, false, 'popup', false);
  }
  if (apc.rootNode) {
    const modals = collectModals(apc.rootNode, mainFrameToken);
    for (let i = 0; i < modals.length; i++) {
      const modal = modals[i];
      walk(modal.node, modal.frameToken, mainFocusedDomId, 'modal', false, false, `modal-${i}`, false);
    }
    const primary = findContentRoot(apc.rootNode);
    walk(primary, mainFrameToken, mainFocusedDomId, 'main', false, false, 'root', true);
  }

  const header = [
    `Title: ${apc.mainFrameData?.title || '(untitled)'}`,
    `URL: ${apc.mainFrameData?.url || '(none)'}`,
    selectionText ? `Selection: ${JSON.stringify(selectionText)}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const body = entries.map(e => e.line).join('\n');
  const rendered = `${header}\n\n${body}`;
  return {
    title: apc.mainFrameData?.title || '',
    url: apc.mainFrameData?.url || '',
    entries,
    byKey,
    rendered,
    approxTokens: Math.ceil(rendered.length / 4),
  };
}

function formatDiff(prev: CompactSnapshot, next: CompactSnapshot): string {
  const lines: string[] = [];
  for (const entry of next.entries) {
    const old = prev.byKey.get(entry.key);
    if (!old) {
      lines.push(`+ ${entry.line}`);
    } else if (old.signature !== entry.signature) {
      lines.push(`~ ${old.line}\n  -> ${entry.line}`);
    }
  }
  for (const entry of prev.entries) {
    if (!next.byKey.has(entry.key)) {
      lines.push(`- ${entry.line}`);
    }
  }
  return lines.length > 0 ? lines.join('\n') : '(no semantic changes)';
}

const DEMO_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>TaskBoard Demo</title></head>
<body>
  <nav>
    <a href="/home">Home</a>
    <a href="/billing">Billing</a>
    <a href="/settings">Settings</a>
  </nav>
  <div class="ad-banner ad-container" style="width: 300px; height: 60px;">Sponsored Promo</div>
  <main>
    <h1>Sprint Backlog</h1>
    <p>Track tasks cleanly — read the <a href="/guide">workflow guide</a> inside prose.</p>
    <button id="new-task" type="button">New Task</button>
    <ul id="task-list">
      <li>Ship APC examples package</li>
      <li>Sync proto with Chromium main</li>
    </ul>
    <details>
      <summary>Release Notes</summary>
      <p>Hidden note unlocked natively by Blink APC.</p>
    </details>
    <dialog id="task-dialog">
      <h2>Create Task</h2>
      <label>Title <input id="task-title" type="text" required placeholder="Task title" /></label>
      <button id="save-task" type="button">Save Task</button>
    </dialog>
  </main>
  <footer>Copyright 2026</footer>
  <script>
    const dialog = document.getElementById('task-dialog');
    document.getElementById('new-task').addEventListener('click', () => dialog.showModal());
    document.getElementById('save-task').addEventListener('click', () => {
      const li = document.createElement('li');
      li.textContent = document.getElementById('task-title').value;
      document.getElementById('task-list').appendChild(li);
      dialog.close();
    });
  </script>
</body>
</html>`;

function printUsage(): void {
  console.log(`Usage: node packages/apc/examples/agent-snapshot-diff.ts [<url>]

Options:
  -h, --help    Show this help message

Without a URL, runs the built-in 3-turn interactive taskboard demo.`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    return;
  }

  let urlArg: string | undefined;
  for (const arg of args) {
    if (arg.startsWith('http://') || arg.startsWith('https://') || arg.startsWith('file://')) {
      urlArg = arg;
    } else {
      console.error(`Unknown argument: ${arg}`);
      printUsage();
      process.exitCode = 1;
      return;
    }
  }

  const browser = await launchChromium();
  try {
    const page = await browser.newPage({viewport: {width: 1280, height: 800}});
    const client = await page.context().newCDPSession(page);

    const measureOverhead = async (capture: ApcCapture) => {
      const rawHtmlBytes = await page.evaluate(() => document.documentElement.outerHTML.length);
      const axTree = await client.send('Accessibility.getFullAXTree');
      const axJsonBytes = JSON.stringify(axTree).length;
      const snap = compactApcSnapshot(capture.apc, capture.dom);
      console.log(
        `Size comparison: rawHTML=${rawHtmlBytes}B | AXTreeJSON=${axJsonBytes}B | APC compact=${snap.rendered.length}B (~${snap.approxTokens} tokens)`,
      );
      return snap;
    };

    if (urlArg) {
      await gotoUrl(page, urlArg);
      const snap = await measureOverhead(await captureApc(page, client));
      console.log('\n--- Compact Agent Snapshot ---');
      console.log(snap.rendered);
      return;
    }

    await page.setContent(DEMO_HTML, {waitUntil: 'load'});

    console.log('=== Turn 1: Initial Page ===');
    const snap1 = await measureOverhead(await captureApc(page, client));
    console.log(snap1.rendered);

    console.log('\n=== Turn 2: After clicking #new-task (Modal pinned first) ===');
    await page.click('#new-task');
    const snap2 = await measureOverhead(await captureApc(page, client));
    console.log(formatDiff(snap1, snap2));

    console.log('\n=== Turn 3: After filling #task-title and clicking #save-task ===');
    await page.fill('#task-title', 'Verify diff key stability');
    await page.click('#save-task');
    const snap3 = await measureOverhead(await captureApc(page, client));
    console.log(formatDiff(snap2, snap3));
  } finally {
    await browser.close();
  }
}

await main();
