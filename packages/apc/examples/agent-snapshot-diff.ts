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
import {captureApc, collectScopedLabels, extractLabelText, gotoUrl, launchChromium, walkApc} from './_cdp.ts';

interface Entry { key: string; signature: string; line: string; }
interface Snapshot { entries: Entry[]; byKey: Map<string, Entry>; text: string; }

const DEMO_HTML = `<!doctype html><html><head><title>TaskBoard</title></head><body>
  <nav><a href="/home">Home</a><a href="/billing">Billing</a></nav>
  <div class="ad-banner ad-container" style="width:300px;height:60px">Sponsored Ad</div>
  <main>
    <h1>Sprint Backlog</h1>
    <p>Track tasks — see the <a href="/guide">workflow guide</a> in prose.</p>
    <button id="new-task" type="button">New Task</button>
    <ul id="tasks"><li>Ship APC examples</li></ul>
    <details><summary>Notes</summary><p>Unlocked natively by Blink APC.</p></details>
    <dialog id="dlg"><h2>Create Task</h2>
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
</body></html>`;

function compactSnapshot(apc: AnnotatedPageContent, dom: DOMSnapshotIndex): Snapshot {
  const entries: Entry[] = [];
  const byKey = new Map<string, Entry>();
  const seenKeys = new Set<string>();
  const pinnedNodes = new Set<ContentNode>();

  const mainFrame = apc.mainFrameData?.documentIdentifier?.serializedToken || 'main';
  const mainFocused = apc.pageInteractionInfo?.focusedNodeId || 0;
  const labels = collectScopedLabels(apc.rootNode, mainFrame);
  collectScopedLabels(apc.popupWindow?.rootNode, mainFrame, labels);

  const scan = (root: ContentNode | undefined, frame: string, focused: number, modalOnly: boolean, prefix: string): void => {
    const insideTextBlock = new Set<ContentNode>();
    const insideLabel = new Set<ContentNode>();

    walkApc(root, frame, (n, f, fFocused, path) => {
      if (modalOnly && pinnedNodes.has(n)) return false;
      if (!modalOnly) pinnedNodes.add(n);

      const a = n.contentAttributes;
      if (!a || a.isAdRelated) return false;
      const roles = a.annotatedRoles || [];
      if (roles.includes(AnnotatedRole.NAV) || roles.includes(AnnotatedRole.FOOTER)) return false;

      const t = a.attributeType;
      const isModal = t === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL || t === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODELESS;
      if (t === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME || isModal) return;

      const inText = insideTextBlock.has(n);
      const inLabel = insideLabel.has(n);
      if (t === ContentAttributeType.CONTENT_ATTRIBUTE_PARAGRAPH || t === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING) {
        for (const c of n.childrenNodes || []) insideTextBlock.add(c);
      } else if (inText) {
        for (const c of n.childrenNodes || []) insideTextBlock.add(c);
      }
      if (a.labelForDomNodeId || inLabel) {
        for (const c of n.childrenNodes || []) insideLabel.add(c);
      }

      const ii = a.interactionInfo;
      const fc = a.contentData.case === 'formControlData' ? a.contentData.value : undefined;
      const anchor = a.contentData.case === 'anchorData' ? a.contentData.value : undefined;
      const actionable = Boolean(fc || anchor || ii?.isTabbable || ii?.isFocusable || (ii?.clickabilityReasons?.length ?? 0) > 0);
      const textLeaf = t === ContentAttributeType.CONTENT_ATTRIBUTE_PARAGRAPH || t === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING || (t === ContentAttributeType.CONTENT_ATTRIBUTE_TEXT && !inText && !inLabel);
      if (!actionable && !textLeaf) return;

      const domId = a.commonAncestorDomNodeId;
      const rawText = t === ContentAttributeType.CONTENT_ATTRIBUTE_TEXT ? (a.contentData.case === 'textData' ? a.contentData.value.textContent : '') : extractAllText(n);
      const label = (a.label || labels.get(`${f}:${domId}`) || (fc ? extractLabelText(n) : rawText) || fc?.placeholder || fc?.fieldName || '').replace(/\s+/g, ' ').trim().slice(0, 90);
      if (!label && !fc) return;

      const key = domId ? `${f}:${domId}` : `${f}:${prefix}:${path}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);

      const tags: string[] = [];
      if (!modalOnly) tags.push('MODAL');
      if (t === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING) tags.push('heading');
      if (fc) tags.push(`input:${FormControlType[fc.formControlType].toLowerCase()}${fc.fieldValue ? ` val=${JSON.stringify(fc.fieldValue)}` : ''}`);
      else if (anchor) tags.push('link');
      else if (actionable) tags.push(ii?.isTabbable ? 'button' : 'clickable');
      if (ii?.clickabilityReasons.includes(ClickabilityReason.ARIA_EXPANDED_TRUE)) tags.push('expanded=true');
      else if (ii?.clickabilityReasons.includes(ClickabilityReason.ARIA_EXPANDED_FALSE)) tags.push('expanded=false');
      if (ii?.interactionDisabledReasons.length) tags.push(`disabled:${ii.interactionDisabledReasons.map(r => InteractionDisabledReason[r].toLowerCase()).join(',')}`);
      const rd = RedactionDecision[a.redactionDecision] || '';
      if (rd.startsWith('REDACTED_')) tags.push(rd.toLowerCase());
      if (domId && domId === fFocused) tags.push('FOCUSED');

      const tag = dom.getForContentNode(n)?.nodeName.toLowerCase() || 'node';
      const line = `[#${entries.length + 1}] ${tags.length ? `[${tags.join(' ')}] ` : ''}"${label}" (${tag})`;
      const entry = {key, signature: `${tags.join(',')}|${label}`, line};
      entries.push(entry);
      byKey.set(key, entry);
      if (fc || anchor) return false;
    }, focused);
  };

  // 1. Pin popups & <dialog> modals first using their own frame tokens
  scan(apc.popupWindow?.rootNode, mainFrame, mainFocused, false, 'popup');
  let modalIdx = 0;
  walkApc(apc.rootNode, mainFrame, (n, f, fFocused) => {
    const t = n.contentAttributes?.attributeType;
    if (t === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL || t === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODELESS) {
      scan(n, f, fFocused, false, `modal-${modalIdx++}`);
      return false;
    }
  }, mainFocused);
  // 2. Walk dominant content root skipping already-pinned modals
  if (apc.rootNode) scan(findContentRoot(apc.rootNode), mainFrame, mainFocused, true, 'root');

  const text = `${apc.mainFrameData?.title || '(untitled)'}\n${entries.map(e => e.line).join('\n')}`;
  return {entries, byKey, text};
}

function diffSnapshots(a: Snapshot, b: Snapshot): string {
  const out = [
    ...b.entries.flatMap(e => {
      const old = a.byKey.get(e.key);
      return !old ? [`+ ${e.line}`] : old.signature !== e.signature ? [`~ ${old.line} -> ${e.line}`] : [];
    }),
    ...a.entries.filter(e => !b.byKey.has(e.key)).map(e => `- ${e.line}`),
  ];
  return out.length ? out.join('\n') : '(no changes)';
}

const browser = await launchChromium();
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  const client = await page.context().newCDPSession(page);
  const url = process.argv.find(a => /^(https?|file):\/\//.test(a));

  const snap = async () => {
    const {apc, dom} = await captureApc(page, client);
    const htmlLen = await page.evaluate(() => document.documentElement.outerHTML.length);
    const axLen = JSON.stringify(await client.send('Accessibility.getFullAXTree')).length;
    const s = compactSnapshot(apc, dom);
    console.log(`Sizes: rawHTML=${htmlLen}B | AXTreeJSON=${axLen}B | APC compact=${s.text.length}B (~${Math.ceil(s.text.length / 4)} tok)`);
    return s;
  };

  if (url) {
    await gotoUrl(page, url);
    console.log((await snap()).text);
  } else {
    await page.setContent(DEMO_HTML, {waitUntil: 'load'});
    const s1 = await snap();
    console.log(`${s1.text}\n\n--- Turn 2: open modal ---`);
    await page.click('#new-task');
    const s2 = await snap();
    console.log(`${diffSnapshots(s1, s2)}\n\n--- Turn 3: submit task ---`);
    await page.fill('#title', 'Verify diff stability');
    await page.click('#save');
    console.log(diffSnapshots(s2, await snap()));
  }
} finally {
  await browser.close();
}
