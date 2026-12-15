import {
  ClickabilityReason,
  ContentAttributeType,
  CssPosition,
  InteractionDisabledReason,
  RedactionDecision,
} from 'chromium-annotated-page-content';
import type {BoundingRect, ContentNode} from 'chromium-annotated-page-content';
import {
  captureApc,
  collectScopedLabels,
  extractLabelText,
  gotoUrl,
  launchChromium,
  walkApc,
} from './_cdp.ts';

interface Overlay {
  zOrder: number;
  label: string;
  rect: BoundingRect;
}

interface FilteredControl {
  category: 'actionable' | 'hoverOnly' | 'blocked';
  selector: string;
  label: string;
  tabbable: boolean;
  reasons: string[];
  blocked: string[];
  redaction?: string;
  center?: [number, number];
}

// Signals that only trigger on pointer hover, without click or keyboard activation
const HOVER_ONLY_REASONS = new Set<ClickabilityReason>([
  ClickabilityReason.HOVER_PSEUDO_CLASS,
  ClickabilityReason.MOUSE_ENTER,
  ClickabilityReason.MOUSE_OVER,
]);

function overlapArea(a: BoundingRect, b: BoundingRect): number {
  const xOverlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const yOverlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return xOverlap * yOverlap;
}

const DEMO_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Actionable Filter Demo</title>
  <style>
    .banner { position: fixed; top: 8px; left: 8px; width: 220px; height: 44px; z-index: 50; }
    .covered { position: fixed; top: 12px; left: 16px; width: 140px; height: 32px; z-index: 10; }
    .hud { position: fixed; inset: 0; pointer-events: none; z-index: 100; }
    .hover:hover { text-decoration: underline; }
    .not-allowed { cursor: not-allowed; }
    .pe-none { pointer-events: none; }
    .clipped { max-height: 0; overflow: hidden; }
  </style>
</head>
<body>
  <div id="cookie-banner" class="banner">Cookie Banner</div>
  <button id="covered-btn" class="covered" type="button">Covered CTA</button>
  <div class="hud">Non-interactive HUD</div>

  <main style="margin-top: 72px">
    <button id="save-btn" type="button">Save Changes</button>
    <a href="/docs">Documentation</a>
    <div id="div-click" style="cursor: pointer" onclick="1">Fake Div Button</div>
    <span class="hover">Hover Trigger</span>
    <button id="soft-disabled" class="not-allowed" type="button">Soft Disabled</button>
    <button id="pe-disabled" class="pe-none" type="button">Pointer None</button>
    <div class="clipped">
      <button id="clipped-btn" type="button">Hidden Offscreen</button>
    </div>
    <label>Volume <input id="volume" type="range" min="0" max="100" step="5" value="40" /></label>
    <label for="pin">PIN</label>
    <input id="pin" type="password" value="1234" />
  </main>
</body>
</html>`;

const browser = await launchChromium();
try {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  const client = await page.context().newCDPSession(page);

  const url = process.argv.find(arg => /^(https?|file):\/\//.test(arg));
  if (url) {
    await gotoUrl(page, url);
  } else {
    await page.setContent(DEMO_HTML, {waitUntil: 'load'});
  }

  const {apc, dom} = await captureApc(page, client);
  const mainFrameToken = apc.mainFrameData?.documentIdentifier?.serializedToken || 'main';
  const labelsByTarget = collectScopedLabels(apc.rootNode, mainFrameToken);

  // 1. Collect hit-testable floating overlays per Document because
  // `documentScopedZOrder` is only comparable within the same document.
  const overlaysByFrame = new Map<string, Overlay[]>();

  walkApc(apc.rootNode, mainFrameToken, (node, frameToken) => {
    const attrs = node.contentAttributes;
    const geom = attrs?.geometry;
    const interaction = attrs?.interactionInfo;
    const domNode = dom.getForContentNode(node);
    const tag = domNode?.nodeName.toLowerCase() || '';

    // Exclude root document shells (whose ROOT node has CssPosition.ABSOLUTE)
    const isDocumentShell =
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_ROOT ||
      tag === '#document' ||
      tag === 'html' ||
      tag === 'body';

    const isFloatingLayer =
      geom?.cssPosition === CssPosition.FIXED ||
      geom?.cssPosition === CssPosition.STICKY ||
      geom?.cssPosition === CssPosition.ABSOLUTE ||
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL;

    const isPointerTransparent = Boolean(
      interaction?.interactionDisabledReasons.includes(InteractionDisabledReason.POINTER_EVENTS_NONE),
    );

    if (
      !attrs ||
      isDocumentShell ||
      !isFloatingLayer ||
      isPointerTransparent ||
      !interaction ||
      !geom?.visibleBoundingBox?.width ||
      !geom.visibleBoundingBox.height
    ) {
      return;
    }

    const id = domNode?.getAttribute('id');
    const list = overlaysByFrame.get(frameToken) || [];
    list.push({
      zOrder: interaction.documentScopedZOrder,
      label: id ? `${tag}#${id}` : tag || 'overlay',
      rect: geom.visibleBoundingBox,
    });
    overlaysByFrame.set(frameToken, list);
  });

  // 2. Classify interactive controls into actionable, hoverOnly, or blocked.
  const items: FilteredControl[] = [];

  walkApc(apc.rootNode, mainFrameToken, (node: ContentNode, frameToken: string) => {
    const attrs = node.contentAttributes;
    if (!attrs || attrs.isAdRelated) return false;
    if (attrs.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME) return;

    const interaction = attrs.interactionInfo;
    const formControl = attrs.contentData.case === 'formControlData' ? attrs.contentData.value : undefined;
    const anchor = attrs.contentData.case === 'anchorData' ? attrs.contentData.value : undefined;
    const reasons = interaction?.clickabilityReasons || [];

    // Require an actual interactive signal so non-interactive `pointer-events: none`
    // or `aria-hidden` containers are not misclassified as blocked controls.
    const isCandidate = Boolean(
      formControl || anchor || interaction?.isTabbable || interaction?.isFocusable || reasons.length > 0,
    );
    if (!isCandidate) return;

    const visibleBox = attrs.geometry?.visibleBoundingBox;
    const hasVisibleBox = Boolean(visibleBox && visibleBox.width > 0 && visibleBox.height > 0);
    const controlZ = interaction?.documentScopedZOrder ?? 0;

    let occludedBy: string | undefined;
    if (visibleBox && hasVisibleBox) {
      const boxArea = visibleBox.width * visibleBox.height;
      const frameOverlays = overlaysByFrame.get(frameToken) || [];
      occludedBy = frameOverlays.find(
        overlay => overlay.zOrder > controlZ && overlapArea(visibleBox, overlay.rect) / boxArea >= 0.5,
      )?.label;
    }

    const blocked = (interaction?.interactionDisabledReasons || []).map(
      reason => InteractionDisabledReason[reason] || String(reason),
    );
    if (!hasVisibleBox) blocked.push('EMPTY_VISIBLE_BOX');
    if (occludedBy) blocked.push(`OCCLUDED_BY(${occludedBy})`);

    const hoverOnly =
      !formControl && !anchor && reasons.length > 0 && reasons.every(reason => HOVER_ONLY_REASONS.has(reason));
    const category =
      interaction?.isDisabled || blocked.length > 0
        ? 'blocked'
        : hoverOnly
          ? 'hoverOnly'
          : 'actionable';

    const domNode = dom.getForContentNode(node);
    const id = domNode?.getAttribute('id');
    const tag = domNode?.nodeName.toLowerCase() || 'node';
    const associatedLabel = labelsByTarget.get(`${frameToken}:${attrs.commonAncestorDomNodeId}`);
    const label = (
      attrs.label ||
      associatedLabel ||
      extractLabelText(node) ||
      formControl?.placeholder ||
      formControl?.fieldName ||
      ''
    ).slice(0, 60);

    items.push({
      category,
      selector: id ? `${tag}#${id}` : tag,
      label,
      tabbable: Boolean(interaction?.isTabbable),
      reasons: reasons.map(reason => ClickabilityReason[reason] || String(reason)),
      blocked,
      redaction:
        attrs.redactionDecision !== RedactionDecision.NO_REDACTION_NECESSARY
          ? RedactionDecision[attrs.redactionDecision]
          : undefined,
      center:
        visibleBox && hasVisibleBox
          ? [Math.round(visibleBox.x + visibleBox.width / 2), Math.round(visibleBox.y + visibleBox.height / 2)]
          : undefined,
    });

    // Skip shadow-DOM editor children inside <input>/<select> to avoid duplicate EDITABLE entries
    if (formControl) return false;
  });

  if (process.argv.includes('--json')) {
    const showAll = process.argv.includes('--include-blocked') || !url;
    console.log(JSON.stringify(showAll ? items : items.filter(item => item.category === 'actionable'), null, 2));
  } else {
    for (const category of ['actionable', 'hoverOnly', 'blocked'] as const) {
      const group = items.filter(item => item.category === category);
      if (group.length === 0) continue;

      console.log(`\n=== ${category.toUpperCase()} (${group.length}) ===`);
      for (const item of group) {
        const coords = item.center ? `@(${item.center.join(',')})` : '(no rect)';
        const blockedPart = item.blocked.length > 0 ? ` blocked=[${item.blocked.join(',')}]` : '';
        const redactionPart = item.redaction ? ` redaction=${item.redaction}` : '';
        console.log(
          `- ${item.selector} "${item.label}" ${coords} tabbable=${item.tabbable} reasons=[${item.reasons.join(',')}]${blockedPart}${redactionPart}`,
        );
      }
    }
  }
} finally {
  await browser.close();
}
