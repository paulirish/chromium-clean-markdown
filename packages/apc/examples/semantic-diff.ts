import {
  AnnotatedRole,
  ClickabilityReason,
  ContentAttributeType,
  InteractionDisabledReason,
  extractAllText,
} from 'chromium-annotated-page-content';
import type {AnnotatedPageContent, DOMSnapshotIndex} from 'chromium-annotated-page-content';
import {captureApc, collectScopedLabels, extractLabelText, gotoUrl, launchChromium, walkApc} from './_cdp.ts';

interface Control {
  key: string;
  label: string;
  tabbable: boolean;
  disabled: boolean;
  disabledReasons: string[];
  clickability: string[];
  visible: boolean;
}

function summarize(apc: AnnotatedPageContent, dom: DOMSnapshotIndex) {
  const mainFrame = apc.mainFrameData?.documentIdentifier?.serializedToken || 'main';
  const labels = collectScopedLabels(apc.rootNode, mainFrame);
  const landmarks = new Set<string>();
  const controls = new Map<string, Control>();
  const tabOrder: string[] = [];
  const counts = new Map<string, number>();

  walkApc(apc.rootNode, mainFrame, (n, frame) => {
    const a = n.contentAttributes;
    if (!a || a.isAdRelated) return false;
    if (a.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME) return;

    for (const r of a.annotatedRoles || []) {
      if (r === AnnotatedRole.MAIN || r === AnnotatedRole.NAV || r === AnnotatedRole.ASIDE) landmarks.add(`${frame}:${AnnotatedRole[r]}`);
    }
    if (a.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING) {
      landmarks.add(`HEADING:${extractAllText(n).replace(/\s+/g, ' ').trim().slice(0, 60)}`);
    }

    const ii = a.interactionInfo;
    const fc = a.contentData.case === 'formControlData' ? a.contentData.value : undefined;
    const anchor = a.contentData.case === 'anchorData' ? a.contentData.value : undefined;
    if (!fc && !anchor && !ii?.isTabbable && !ii?.isFocusable && !(ii?.clickabilityReasons.length)) return;

    const label = (a.label || labels.get(`${frame}:${a.commonAncestorDomNodeId}`) || extractLabelText(n) || fc?.placeholder || fc?.fieldName || '').slice(0, 70);
    const domNode = dom.getForContentNode(n);
    const base = domNode?.getAttribute('data-testid') ? `${frame}:testid:${domNode.getAttribute('data-testid')}` :
      domNode?.getAttribute('id') ? `${frame}:id:${domNode.getAttribute('id')}` :
      fc?.fieldName ? `${frame}:field:${fc.fieldName}` :
      anchor?.url ? `${frame}:link:${anchor.url}` : `${frame}:${ContentAttributeType[a.attributeType]}:${label}`;
    const idx = (counts.get(base) || 0) + 1;
    counts.set(base, idx);
    const key = idx === 1 ? base : `${base}#${idx}`;

    const vis = a.geometry?.visibleBoundingBox;
    const item: Control = {
      key,
      label,
      tabbable: Boolean(ii?.isTabbable),
      disabled: Boolean(ii?.isDisabled),
      disabledReasons: (ii?.interactionDisabledReasons || []).map(r => InteractionDisabledReason[r] || String(r)).sort(),
      clickability: (ii?.clickabilityReasons || []).map(r => ClickabilityReason[r] || String(r)).sort(),
      visible: Boolean(vis && vis.width > 0 && vis.height > 0),
    };
    controls.set(key, item);
    if (item.tabbable) tabOrder.push(key);
    if (fc) return false;
  });

  return {landmarks, controls, tabOrder};
}

const BASELINE_HTML = `<!doctype html><html><head><title>Checkout</title></head><body><main>
  <h1>Order Summary</h1><p>Original shipping copy.</p>
  <button data-testid="export-btn" type="button">Export CSV</button>
  <button data-testid="checkout-btn" type="button">Checkout</button>
  <button data-testid="details-toggle" aria-expanded="false" type="button">Details</button>
</main></body></html>`;

// Adds wrapper/Tailwind/copy churn (ignored) + 2 real regressions (export-btn -> div onclick, checkout-btn clipped)
const CANDIDATE_HTML = `<!doctype html><html><head><title>Checkout</title></head><body><div class="tw-shell"><main class="tw-card">
  <div class="tw-hdr"><h1>Order Summary</h1></div><p>Updated promotional copy.</p>
  <div data-testid="export-btn" style="cursor:pointer" onclick="1">Export CSV</div>
  <div style="max-height:0;overflow:hidden"><button data-testid="checkout-btn" type="button">Checkout</button></div>
  <button data-testid="details-toggle" aria-expanded="true" type="button">Details</button>
</main></div></body></html>`;

const browser = await launchChromium();
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  const client = await page.context().newCDPSession(page);
  const urls = process.argv.slice(2).filter(a => /^(https?|file):\/\//.test(a));

  if (urls[0]) await gotoUrl(page, urls[0]); else await page.setContent(BASELINE_HTML, {waitUntil: 'load'});
  const baseCap = await captureApc(page, client);
  const base = summarize(baseCap.apc, baseCap.dom);

  if (urls[1]) await gotoUrl(page, urls[1]); else await page.setContent(CANDIDATE_HTML, {waitUntil: 'load'});
  const candCap = await captureApc(page, client);
  const cand = summarize(candCap.apc, candCap.dom);

  let regressions = 0;
  for (const lm of base.landmarks) {
    if (!cand.landmarks.has(lm) && (lm.endsWith(':MAIN') || lm.startsWith('HEADING:'))) {
      regressions++;
      console.log(`! Missing landmark: ${lm}`);
    }
  }
  for (const [key, prev] of base.controls) {
    const next = cand.controls.get(key);
    if (!next) { regressions++; console.log(`! Control removed: ${key}`); continue; }
    if (prev.tabbable && !next.tabbable) { regressions++; console.log(`! Lost tabbability: ${key} ("${next.label}")`); }
    if (!prev.disabled && next.disabled) { regressions++; console.log(`! Became disabled: ${key} ("${next.label}")`); }
    if (prev.label && !next.label) { regressions++; console.log(`! Lost label: ${key} (was "${prev.label}")`); }
    if (prev.visible && !next.visible) { regressions++; console.log(`! Became invisible: ${key} ("${next.label}")`); }
    const newDisables = next.disabledReasons.filter(r => !prev.disabledReasons.includes(r));
    if (newDisables.length) { regressions++; console.log(`! Disabled (${newDisables}): ${key}`); }
    if (prev.clickability.join(',') !== next.clickability.join(',')) {
      console.log(`~ Clickability: ${key} [${prev.clickability}] -> [${next.clickability}]`);
    }
  }
  if (base.tabOrder.join('|') !== cand.tabOrder.join('|')) {
    console.log(`~ Tab order: ${base.tabOrder.join(' -> ')}  ==>  ${cand.tabOrder.join(' -> ')}`);
  }
  console.log(`\nRegressions: ${regressions}`);
  if (regressions > 0 && process.argv.includes('--fail-on-regression')) process.exitCode = 1;
} finally {
  await browser.close();
}
