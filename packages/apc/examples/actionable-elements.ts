import {
  ClickabilityReason,
  ContentAttributeType,
  CssPosition,
  InteractionDisabledReason,
  RedactionDecision,
} from 'chromium-annotated-page-content';
import type {BoundingRect, ContentNode} from 'chromium-annotated-page-content';
import {captureApc, collectScopedLabels, extractLabelText, gotoUrl, launchChromium, walkApc} from './_cdp.ts';

interface Overlay { z: number; label: string; rect: BoundingRect; }

const HOVER_ONLY = new Set([ClickabilityReason.HOVER_PSEUDO_CLASS, ClickabilityReason.MOUSE_ENTER, ClickabilityReason.MOUSE_OVER]);
const overlapArea = (a: BoundingRect, b: BoundingRect) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

const DEMO_HTML = `<!doctype html><html><head><title>Actionable Filter</title><style>
  .banner { position:fixed; top:8px; left:8px; width:220px; height:44px; z-index:50; }
  .covered { position:fixed; top:12px; left:16px; width:140px; height:32px; z-index:10; }
  .hud { position:fixed; inset:0; pointer-events:none; z-index:100; }
  .hover:hover { text-decoration:underline; } .not-allowed { cursor:not-allowed; }
  .pe-none { pointer-events:none; } .clipped { max-height:0; overflow:hidden; }
</style></head><body>
  <div id="cookie-banner" class="banner">Cookie Banner</div>
  <button id="covered-btn" class="covered" type="button">Covered CTA</button>
  <div class="hud">Non-interactive HUD</div>
  <main style="margin-top:72px">
    <button id="save-btn" type="button">Save Changes</button>
    <a href="/docs">Documentation</a>
    <div id="div-click" style="cursor:pointer" onclick="1">Fake Div Button</div>
    <span class="hover">Hover Trigger</span>
    <button id="soft-disabled" class="not-allowed" type="button">Soft Disabled</button>
    <button id="pe-disabled" class="pe-none" type="button">Pointer None</button>
    <div class="clipped"><button id="clipped-btn" type="button">Hidden Offscreen</button></div>
    <label>Volume <input id="volume" type="range" min="0" max="100" step="5" value="40" /></label>
    <label for="pin">PIN</label><input id="pin" type="password" value="1234" />
  </main>
</body></html>`;

const browser = await launchChromium();
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  const client = await page.context().newCDPSession(page);
  const url = process.argv.find(a => /^(https?|file):\/\//.test(a));
  if (url) await gotoUrl(page, url);
  else await page.setContent(DEMO_HTML, {waitUntil: 'load'});

  const {apc, dom} = await captureApc(page, client);
  const mainFrame = apc.mainFrameData?.documentIdentifier?.serializedToken || 'main';
  const labels = collectScopedLabels(apc.rootNode, mainFrame);
  const overlays = new Map<string, Overlay[]>();

  walkApc(apc.rootNode, mainFrame, (n, frame) => {
    const a = n.contentAttributes;
    const g = a?.geometry;
    const ii = a?.interactionInfo;
    const domNode = dom.getForContentNode(n);
    const tag = domNode?.nodeName.toLowerCase() || '';
    const isShell = a?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_ROOT || tag === '#document' || tag === 'html' || tag === 'body';
    const isPos = g?.cssPosition === CssPosition.FIXED || g?.cssPosition === CssPosition.STICKY || g?.cssPosition === CssPosition.ABSOLUTE || a?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL;
    if (!a || isShell || !isPos || !ii || !g?.visibleBoundingBox?.width || !g.visibleBoundingBox.height || ii.interactionDisabledReasons.includes(InteractionDisabledReason.POINTER_EVENTS_NONE)) return;
    const id = domNode?.getAttribute('id');
    const list = overlays.get(frame) || [];
    list.push({z: ii.documentScopedZOrder, label: id ? `${tag}#${id}` : tag || 'overlay', rect: g.visibleBoundingBox});
    overlays.set(frame, list);
  });

  const items: {category: 'actionable' | 'hoverOnly' | 'blocked'; selector: string; label: string; tabbable: boolean; reasons: string[]; blocked: string[]; redaction?: string; center?: [number, number]}[] = [];

  walkApc(apc.rootNode, mainFrame, (n: ContentNode, frame: string) => {
    const a = n.contentAttributes;
    if (!a || a.isAdRelated) return false;
    if (a.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME) return;
    const ii = a.interactionInfo;
    const fc = a.contentData.case === 'formControlData' ? a.contentData.value : undefined;
    const anchor = a.contentData.case === 'anchorData' ? a.contentData.value : undefined;
    const reasons = ii?.clickabilityReasons || [];
    if (!fc && !anchor && !ii?.isTabbable && !ii?.isFocusable && reasons.length === 0) return;

    const vis = a.geometry?.visibleBoundingBox;
    const hasBox = Boolean(vis && vis.width > 0 && vis.height > 0);
    const area = vis ? vis.width * vis.height : 0;
    const occ = vis && hasBox ? (overlays.get(frame) || []).find(o => o.z > (ii?.documentScopedZOrder ?? 0) && overlapArea(vis, o.rect) / area >= 0.5)?.label : undefined;

    const blocked = (ii?.interactionDisabledReasons || []).map(r => InteractionDisabledReason[r] || String(r));
    if (!hasBox) blocked.push('EMPTY_VISIBLE_BOX');
    if (occ) blocked.push(`OCCLUDED_BY(${occ})`);
    const hoverOnly = !fc && !anchor && reasons.length > 0 && reasons.every(r => HOVER_ONLY.has(r));
    const category = ii?.isDisabled || blocked.length > 0 ? 'blocked' : hoverOnly ? 'hoverOnly' : 'actionable';

    const domNode = dom.getForContentNode(n);
    const id = domNode?.getAttribute('id');
    const tag = domNode?.nodeName.toLowerCase() || 'node';
    const label = (a.label || labels.get(`${frame}:${a.commonAncestorDomNodeId}`) || extractLabelText(n) || fc?.placeholder || fc?.fieldName || '').slice(0, 60);

    items.push({
      category,
      selector: id ? `${tag}#${id}` : tag,
      label,
      tabbable: Boolean(ii?.isTabbable),
      reasons: reasons.map(r => ClickabilityReason[r] || String(r)),
      blocked,
      redaction: a.redactionDecision !== RedactionDecision.NO_REDACTION_NECESSARY ? RedactionDecision[a.redactionDecision] : undefined,
      center: vis && hasBox ? [Math.round(vis.x + vis.width / 2), Math.round(vis.y + vis.height / 2)] : undefined,
    });
    if (fc) return false;
  });

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(process.argv.includes('--include-blocked') || !url ? items : items.filter(i => i.category === 'actionable'), null, 2));
  } else {
    for (const cat of ['actionable', 'hoverOnly', 'blocked'] as const) {
      const group = items.filter(i => i.category === cat);
      if (!group.length) continue;
      console.log(`\n=== ${cat.toUpperCase()} (${group.length}) ===`);
      for (const i of group) console.log(`- ${i.selector} "${i.label}" ${i.center ? `@(${i.center})` : '(no rect)'} tabbable=${i.tabbable} reasons=[${i.reasons}]${i.blocked.length ? ` blocked=[${i.blocked}]` : ''}${i.redaction ? ` redaction=${i.redaction}` : ''}`);
    }
  }
} finally {
  await browser.close();
}
