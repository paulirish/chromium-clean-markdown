import {
  AnnotatedRole,
  ClickabilityReason,
  ContentAttributeType,
  InteractionDisabledReason,
  extractAllText,
} from 'chromium-annotated-page-content';
import type {AnnotatedPageContent, DOMSnapshotIndex} from 'chromium-annotated-page-content';
import {
  captureApc,
  collectScopedLabels,
  extractLabelText,
  gotoUrl,
  launchChromium,
  walkApc,
} from './_cdp.ts';

interface Control {
  key: string;
  label: string;
  tabbable: boolean;
  disabled: boolean;
  disabledReasons: string[];
  clickability: string[];
  visible: boolean;
}

interface SemanticSummary {
  landmarks: Set<string>;
  controls: Map<string, Control>;
  tabOrder: string[];
}

function summarize(apc: AnnotatedPageContent, dom: DOMSnapshotIndex): SemanticSummary {
  const mainFrameToken = apc.mainFrameData?.documentIdentifier?.serializedToken || 'main';
  const labelsByTarget = collectScopedLabels(apc.rootNode, mainFrameToken);
  const landmarks = new Set<string>();
  const controls = new Map<string, Control>();
  const tabOrder: string[] = [];
  const seenKeyCounts = new Map<string, number>();

  walkApc(apc.rootNode, mainFrameToken, (node, frameToken) => {
    const attrs = node.contentAttributes;
    if (!attrs || attrs.isAdRelated) return false;
    if (attrs.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME) return;

    // Compare structural landmark roles and headings rather than body prose snippets
    // so copy edits inside <main> don't trigger false "missing landmark" diffs.
    for (const role of attrs.annotatedRoles || []) {
      if (role === AnnotatedRole.MAIN || role === AnnotatedRole.NAV || role === AnnotatedRole.ASIDE) {
        landmarks.add(`${frameToken}:${AnnotatedRole[role]}`);
      }
    }
    if (attrs.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING) {
      const headingText = extractAllText(node).replace(/\s+/g, ' ').trim().slice(0, 60);
      landmarks.add(`HEADING:${headingText}`);
    }

    const interaction = attrs.interactionInfo;
    const formControl =
      attrs.contentData.case === 'formControlData' ? attrs.contentData.value : undefined;
    const anchor = attrs.contentData.case === 'anchorData' ? attrs.contentData.value : undefined;
    const hasClickReasons = (interaction?.clickabilityReasons.length ?? 0) > 0;
    const isInteractive = Boolean(
      formControl || anchor || interaction?.isTabbable || interaction?.isFocusable || hasClickReasons,
    );
    if (!isInteractive) return;

    const associatedLabel = labelsByTarget.get(`${frameToken}:${attrs.commonAncestorDomNodeId}`);
    const label = (
      attrs.label ||
      associatedLabel ||
      extractLabelText(node) ||
      formControl?.placeholder ||
      formControl?.fieldName ||
      ''
    ).slice(0, 70);

    // Anchor controls using stable DOM attributes first, falling back to semantic metadata
    const domNode = dom.getForContentNode(node);
    const testId = domNode?.getAttribute('data-testid');
    const domId = domNode?.getAttribute('id');
    let baseKey: string;
    if (testId) {
      baseKey = `${frameToken}:testid:${testId}`;
    } else if (domId) {
      baseKey = `${frameToken}:id:${domId}`;
    } else if (formControl?.fieldName) {
      baseKey = `${frameToken}:field:${formControl.fieldName}`;
    } else if (anchor?.url) {
      baseKey = `${frameToken}:link:${anchor.url}`;
    } else {
      baseKey = `${frameToken}:${ContentAttributeType[attrs.attributeType]}:${label}`;
    }

    const count = (seenKeyCounts.get(baseKey) || 0) + 1;
    seenKeyCounts.set(baseKey, count);
    const key = count === 1 ? baseKey : `${baseKey}#${count}`;

    const visibleBox = attrs.geometry?.visibleBoundingBox;
    const item: Control = {
      key,
      label,
      tabbable: Boolean(interaction?.isTabbable),
      disabled: Boolean(interaction?.isDisabled),
      disabledReasons: (interaction?.interactionDisabledReasons || [])
        .map(reason => InteractionDisabledReason[reason] || String(reason))
        .sort(),
      clickability: (interaction?.clickabilityReasons || [])
        .map(reason => ClickabilityReason[reason] || String(reason))
        .sort(),
      visible: Boolean(visibleBox && visibleBox.width > 0 && visibleBox.height > 0),
    };

    controls.set(key, item);
    if (item.tabbable) tabOrder.push(key);

    // Skip shadow-DOM editor children inside <input>/<select>
    if (formControl) return false;
  });

  return {landmarks, controls, tabOrder};
}

const BASELINE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checkout</title></head>
<body>
  <main>
    <h1>Order Summary</h1>
    <p>Original shipping copy.</p>
    <button data-testid="export-btn" type="button">Export CSV</button>
    <button data-testid="checkout-btn" type="button">Checkout</button>
    <button data-testid="details-toggle" aria-expanded="false" type="button">Details</button>
  </main>
</body>
</html>`;

// Adds wrapper <div> + Tailwind class churn + prose edits (should be ignored),
// alongside two real regressions:
// 1. `export-btn` refactored from <button> to <div onclick> (loses isTabbable)
// 2. `checkout-btn` clipped by `max-height:0; overflow:hidden` (VISUALLY_UNREACHABLE)
const CANDIDATE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checkout</title></head>
<body>
  <div class="tw-shell">
    <main class="tw-card">
      <div class="tw-hdr"><h1>Order Summary</h1></div>
      <p>Updated promotional copy.</p>
      <div data-testid="export-btn" style="cursor: pointer" onclick="1">Export CSV</div>
      <div style="max-height: 0; overflow: hidden">
        <button data-testid="checkout-btn" type="button">Checkout</button>
      </div>
      <button data-testid="details-toggle" aria-expanded="true" type="button">Details</button>
    </main>
  </div>
</body>
</html>`;

const browser = await launchChromium();
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  const client = await page.context().newCDPSession(page);
  const urls = process.argv.slice(2).filter(arg => /^(https?|file):\/\//.test(arg));

  if (urls[0]) {
    await gotoUrl(page, urls[0]);
  } else {
    await page.setContent(BASELINE_HTML, {waitUntil: 'load'});
  }
  const baseCap = await captureApc(page, client);
  const baseline = summarize(baseCap.apc, baseCap.dom);

  if (urls[1]) {
    await gotoUrl(page, urls[1]);
  } else {
    await page.setContent(CANDIDATE_HTML, {waitUntil: 'load'});
  }
  const candCap = await captureApc(page, client);
  const candidate = summarize(candCap.apc, candCap.dom);

  let regressions = 0;

  for (const landmark of baseline.landmarks) {
    if (!candidate.landmarks.has(landmark) && (landmark.endsWith(':MAIN') || landmark.startsWith('HEADING:'))) {
      regressions++;
      console.log(`! Missing landmark: ${landmark}`);
    }
  }

  for (const [key, prev] of baseline.controls) {
    const next = candidate.controls.get(key);
    if (!next) {
      regressions++;
      console.log(`! Control removed: ${key}`);
      continue;
    }
    if (prev.tabbable && !next.tabbable) {
      regressions++;
      console.log(`! Lost tabbability: ${key} ("${next.label}")`);
    }
    if (!prev.disabled && next.disabled) {
      regressions++;
      console.log(`! Became disabled: ${key} ("${next.label}")`);
    }
    if (prev.label && !next.label) {
      regressions++;
      console.log(`! Lost label: ${key} (was "${prev.label}")`);
    }
    if (prev.visible && !next.visible) {
      regressions++;
      console.log(`! Became invisible: ${key} ("${next.label}")`);
    }

    const newDisables = next.disabledReasons.filter(reason => !prev.disabledReasons.includes(reason));
    if (newDisables.length > 0) {
      regressions++;
      console.log(`! Disabled (${newDisables.join(',')}): ${key}`);
    }

    if (prev.clickability.join(',') !== next.clickability.join(',')) {
      console.log(`~ Clickability: ${key} [${prev.clickability.join(',')}] -> [${next.clickability.join(',')}]`);
    }
  }

  if (baseline.tabOrder.join('|') !== candidate.tabOrder.join('|')) {
    console.log(`~ Tab order: ${baseline.tabOrder.join(' -> ')}  ==>  ${candidate.tabOrder.join(' -> ')}`);
  }

  console.log(`\nRegressions: ${regressions}`);
  if (regressions > 0 && process.argv.includes('--fail-on-regression')) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
