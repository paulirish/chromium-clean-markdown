import {
  AnnotatedRole,
  ClickabilityReason,
  ContentAttributeType,
  FormControlType,
  InteractionDisabledReason,
  RedactionDecision,
  extractAllText,
  findContentRoot,
} from 'chromium-annotated-page-content';
import type {AnnotatedPageContent, ContentNode, DOMSnapshotIndex} from 'chromium-annotated-page-content';
import {
  captureApc,
  collectScopedLabels,
  extractLabelText,
  gotoUrl,
  launchChromium,
  walkApc,
} from './_cdp.ts';

interface SnapshotEntry {
  key: string;
  signature: string;
  line: string;
}

interface CompactSnapshot {
  entries: SnapshotEntry[];
  byKey: Map<string, SnapshotEntry>;
  text: string;
}

const DEMO_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>TaskBoard</title>
</head>
<body>
  <nav>
    <a href="/home">Home</a>
    <a href="/billing">Billing</a>
  </nav>
  <div class="ad-banner ad-container" style="width: 300px; height: 60px">Sponsored Ad</div>

  <main>
    <h1>Sprint Backlog</h1>
    <p>Track tasks — see the <a href="/guide">workflow guide</a> in prose.</p>
    <button id="new-task" type="button">New Task</button>
    <ul id="tasks">
      <li>Ship APC examples</li>
    </ul>
    <details>
      <summary>Notes</summary>
      <p>Unlocked natively by Blink APC.</p>
    </details>
    <dialog id="dlg">
      <h2>Create Task</h2>
      <label>Title <input id="title" type="text" required placeholder="Task title" /></label>
      <button id="save" type="button">Save Task</button>
    </dialog>
  </main>

  <footer>Copyright 2026</footer>
  <script>
    const dlg = document.getElementById('dlg');
    document.getElementById('new-task').onclick = () => dlg.showModal();
    document.getElementById('save').onclick = () => {
      const li = document.createElement('li');
      li.textContent = document.getElementById('title').value;
      document.getElementById('tasks').appendChild(li);
      dlg.close();
    };
  </script>
</body>
</html>`;

function compactSnapshot(apc: AnnotatedPageContent, dom: DOMSnapshotIndex): CompactSnapshot {
  const entries: SnapshotEntry[] = [];
  const byKey = new Map<string, SnapshotEntry>();
  const seenKeys = new Set<string>();
  const pinnedModalNodes = new Set<ContentNode>();

  const mainFrameToken = apc.mainFrameData?.documentIdentifier?.serializedToken || 'main';
  const mainFocusedDomId = apc.pageInteractionInfo?.focusedNodeId || 0;

  const labelsByTarget = collectScopedLabels(apc.rootNode, mainFrameToken);
  collectScopedLabels(apc.popupWindow?.rootNode, mainFrameToken, labelsByTarget);

  const scanSubtree = (
    root: ContentNode | undefined,
    initialFrameToken: string,
    initialFocusedDomId: number,
    isModalPinPass: boolean,
    fallbackPrefix: string,
  ): void => {
    // Track text containers and consumed `<label>` parents so we don't emit
    // duplicate `#text` lines while still traversing into nested links/inputs.
    const suppressedTextBlocks = new Set<ContentNode>();
    const suppressedLabelParents = new Set<ContentNode>();

    walkApc(
      root,
      initialFrameToken,
      (node, frameToken, focusedDomId, pathKey) => {
        if (!isModalPinPass && pinnedModalNodes.has(node)) {
          return false;
        }
        if (isModalPinPass) {
          pinnedModalNodes.add(node);
        }

        const attrs = node.contentAttributes;
        if (!attrs || attrs.isAdRelated) return false;

        const roles = attrs.annotatedRoles || [];
        if (roles.includes(AnnotatedRole.NAV) || roles.includes(AnnotatedRole.FOOTER)) {
          return false;
        }

        const attrType = attrs.attributeType;
        const isModalContainer =
          attrType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL ||
          attrType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODELESS;

        // Containers organize the tree, rather than acting as leaf items themselves
        if (attrType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME || isModalContainer) {
          return;
        }

        const insideTextBlock = suppressedTextBlocks.has(node);
        const insideConsumedLabel = suppressedLabelParents.has(node);

        if (
          insideTextBlock ||
          attrType === ContentAttributeType.CONTENT_ATTRIBUTE_PARAGRAPH ||
          attrType === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING
        ) {
          for (const child of node.childrenNodes || []) suppressedTextBlocks.add(child);
        }
        if (insideConsumedLabel || attrs.labelForDomNodeId) {
          for (const child of node.childrenNodes || []) suppressedLabelParents.add(child);
        }

        const interaction = attrs.interactionInfo;
        const formControl =
          attrs.contentData.case === 'formControlData' ? attrs.contentData.value : undefined;
        const anchor = attrs.contentData.case === 'anchorData' ? attrs.contentData.value : undefined;

        const isActionable = Boolean(
          formControl ||
            anchor ||
            interaction?.isTabbable ||
            interaction?.isFocusable ||
            (interaction?.clickabilityReasons?.length ?? 0) > 0,
        );
        const isStandaloneText =
          attrType === ContentAttributeType.CONTENT_ATTRIBUTE_PARAGRAPH ||
          attrType === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING ||
          (attrType === ContentAttributeType.CONTENT_ATTRIBUTE_TEXT &&
            !insideTextBlock &&
            !insideConsumedLabel);

        if (!isActionable && !isStandaloneText) return;

        const domId = attrs.commonAncestorDomNodeId;
        const leafText =
          attrType === ContentAttributeType.CONTENT_ATTRIBUTE_TEXT
            ? attrs.contentData.case === 'textData'
              ? attrs.contentData.value.textContent
              : ''
            : extractAllText(node);

        const associatedLabel = domId ? labelsByTarget.get(`${frameToken}:${domId}`) : undefined;
        const label = (
          attrs.label ||
          associatedLabel ||
          (formControl ? extractLabelText(node) : leafText) ||
          formControl?.placeholder ||
          formControl?.fieldName ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 90);

        if (!label && !formControl) return;

        // Key across turns using stable (frameToken, backendNodeId) or tree path fallback
        const key = domId ? `${frameToken}:${domId}` : `${frameToken}:${fallbackPrefix}:${pathKey}`;
        if (seenKeys.has(key)) return;
        seenKeys.add(key);

        const tags: string[] = [];
        if (isModalPinPass) tags.push('MODAL');
        if (attrType === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING) tags.push('heading');

        if (formControl) {
          const valPart = formControl.fieldValue ? ` val=${JSON.stringify(formControl.fieldValue)}` : '';
          tags.push(`input:${FormControlType[formControl.formControlType].toLowerCase()}${valPart}`);
        } else if (anchor) {
          tags.push('link');
        } else if (isActionable) {
          tags.push(interaction?.isTabbable ? 'button' : 'clickable');
        }

        if (interaction?.clickabilityReasons.includes(ClickabilityReason.ARIA_EXPANDED_TRUE)) {
          tags.push('expanded=true');
        } else if (interaction?.clickabilityReasons.includes(ClickabilityReason.ARIA_EXPANDED_FALSE)) {
          tags.push('expanded=false');
        }

        if (interaction?.interactionDisabledReasons.length) {
          const disabledList = interaction.interactionDisabledReasons
            .map(reason => InteractionDisabledReason[reason].toLowerCase())
            .join(',');
          tags.push(`disabled:${disabledList}`);
        }

        const redactionName = RedactionDecision[attrs.redactionDecision] || '';
        if (redactionName.startsWith('REDACTED_')) {
          tags.push(redactionName.toLowerCase());
        }
        if (domId && domId === focusedDomId) {
          tags.push('FOCUSED');
        }

        const domTag = dom.getForContentNode(node)?.nodeName.toLowerCase() || 'node';
        const tagPrefix = tags.length > 0 ? `[${tags.join(' ')}] ` : '';
        const line = `[#${entries.length + 1}] ${tagPrefix}"${label}" (${domTag})`;
        const entry = {key, signature: `${tags.join(',')}|${label}`, line};

        entries.push(entry);
        byKey.set(key, entry);

        // Skip shadow-DOM editor/child text inside inputs and links
        if (formControl || anchor) return false;
      },
      initialFocusedDomId,
    );
  };

  // 1. Pin open popups and <dialog> modals first so token limits never truncate them
  scanSubtree(apc.popupWindow?.rootNode, mainFrameToken, mainFocusedDomId, true, 'popup');

  let modalIndex = 0;
  walkApc(
    apc.rootNode,
    mainFrameToken,
    (node, frameToken, focusedDomId) => {
      const attrType = node.contentAttributes?.attributeType;
      if (
        attrType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL ||
        attrType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODELESS
      ) {
        scanSubtree(node, frameToken, focusedDomId, true, `modal-${modalIndex++}`);
        return false;
      }
    },
    mainFocusedDomId,
  );

  // 2. Walk the dominant content root, skipping modals already pinned above
  if (apc.rootNode) {
    scanSubtree(findContentRoot(apc.rootNode), mainFrameToken, mainFocusedDomId, false, 'root');
  }

  const title = apc.mainFrameData?.title || '(untitled)';
  const text = `${title}\n${entries.map(entry => entry.line).join('\n')}`;
  return {entries, byKey, text};
}

function diffSnapshots(prev: CompactSnapshot, next: CompactSnapshot): string {
  const lines: string[] = [];

  for (const entry of next.entries) {
    const previous = prev.byKey.get(entry.key);
    if (!previous) {
      lines.push(`+ ${entry.line}`);
    } else if (previous.signature !== entry.signature) {
      lines.push(`~ ${previous.line} -> ${entry.line}`);
    }
  }

  for (const entry of prev.entries) {
    if (!next.byKey.has(entry.key)) {
      lines.push(`- ${entry.line}`);
    }
  }

  return lines.length > 0 ? lines.join('\n') : '(no changes)';
}

const browser = await launchChromium();
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  const client = await page.context().newCDPSession(page);
  const url = process.argv.find(arg => /^(https?|file):\/\//.test(arg));

  const captureAndMeasure = async (): Promise<CompactSnapshot> => {
    const {apc, dom} = await captureApc(page, client);
    const htmlBytes = await page.evaluate(() => document.documentElement.outerHTML.length);
    const axTreeJsonBytes = JSON.stringify(await client.send('Accessibility.getFullAXTree')).length;
    const snapshot = compactSnapshot(apc, dom);
    const approxTokens = Math.ceil(snapshot.text.length / 4);
    console.log(
      `Sizes: rawHTML=${htmlBytes}B | AXTreeJSON=${axTreeJsonBytes}B | APC compact=${snapshot.text.length}B (~${approxTokens} tok)`,
    );
    return snapshot;
  };

  if (url) {
    await gotoUrl(page, url);
    console.log((await captureAndMeasure()).text);
  } else {
    await page.setContent(DEMO_HTML, {waitUntil: 'load'});

    const turn1 = await captureAndMeasure();
    console.log(`${turn1.text}\n\n--- Turn 2: open modal ---`);

    await page.click('#new-task');
    const turn2 = await captureAndMeasure();
    console.log(`${diffSnapshots(turn1, turn2)}\n\n--- Turn 3: submit task ---`);

    await page.fill('#title', 'Verify diff stability');
    await page.click('#save');
    const turn3 = await captureAndMeasure();
    console.log(diffSnapshots(turn2, turn3));
  }
} finally {
  await browser.close();
}
