import {isFieldSet} from '@bufbuild/protobuf';
import {
  ClickabilityReason,
  ContentAttributeType,
  CssPosition,
  FormControlType,
  InteractionDisabledReason,
  RangeDataSchema,
  RedactionDecision,
} from 'chromium-annotated-page-content';
import type {
  AnnotatedPageContent,
  BoundingRect,
  ContentNode,
  DOMSnapshotIndex,
} from 'chromium-annotated-page-content';
import {captureApc, collectScopedLabels, extractLabelText, gotoUrl, launchChromium} from './_cdp.ts';

type ElementCategory = 'actionable' | 'hoverOnly' | 'blocked';

interface FilteredElement {
  category: ElementCategory;
  frameToken: string;
  tag: string;
  id?: string;
  testId?: string;
  label: string;
  attributeType: string;
  controlType?: string;
  clickabilityReasons: string[];
  disabledReasons: string[];
  occludedBy?: string;
  redaction?: string;
  isTabbable: boolean;
  isFocusable: boolean;
  zOrder: number;
  center?: {x: number; y: number};
  visibleRect?: {x: number; y: number; width: number; height: number};
  range?: {min?: number; max?: number; current?: number; step?: number};
}

interface FloatingOverlay {
  zOrder: number;
  label: string;
  rect: BoundingRect;
}

const HOVER_ONLY_REASONS = new Set<ClickabilityReason>([
  ClickabilityReason.HOVER_PSEUDO_CLASS,
  ClickabilityReason.MOUSE_ENTER,
  ClickabilityReason.MOUSE_OVER,
]);

const PRIMARY_CLICK_REASONS = new Set<ClickabilityReason>([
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

function rectsOverlapArea(a: BoundingRect, b: BoundingRect): number {
  const xOverlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const yOverlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return xOverlap * yOverlap;
}

/**
 * Collect floating overlays grouped per `frameToken`, since `documentScopedZOrder`
 * is strictly relative to nodes in the same `Document`.
 */
function collectOverlaysByFrame(
  root: ContentNode,
  initialFrameToken: string,
  dom: DOMSnapshotIndex,
): Map<string, FloatingOverlay[]> {
  const byFrame = new Map<string, FloatingOverlay[]>();

  function walk(node: ContentNode, frameToken: string): void {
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

    const geom = attrs?.geometry;
    const ii = attrs?.interactionInfo;
    const isPointerTransparent = Boolean(
      ii?.interactionDisabledReasons?.includes(InteractionDisabledReason.POINTER_EVENTS_NONE),
    );
    const isOverlayPosition =
      geom?.cssPosition === CssPosition.FIXED ||
      geom?.cssPosition === CssPosition.STICKY ||
      geom?.cssPosition === CssPosition.ABSOLUTE ||
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL ||
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODELESS;

    const domNode = dom.getForContentNode(node);
    const tag = domNode?.nodeName.toLowerCase() || '';
    const isDocumentShell =
      attrs?.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_ROOT ||
      tag === '#document' ||
      tag === 'html' ||
      tag === 'body';

    if (
      attrs &&
      !isDocumentShell &&
      !isPointerTransparent &&
      isOverlayPosition &&
      geom?.visibleBoundingBox &&
      geom.visibleBoundingBox.width > 0 &&
      geom.visibleBoundingBox.height > 0 &&
      ii
    ) {
      const id = domNode?.getAttribute('id');
      const cls = domNode?.getAttribute('class');
      const labelName = tag || 'overlay';
      const list = byFrame.get(currentFrame) || [];
      list.push({
        zOrder: ii.documentScopedZOrder,
        label: id ? `${labelName}#${id}` : cls ? `${labelName}.${cls.split(/\s+/)[0]}` : labelName,
        rect: geom.visibleBoundingBox,
      });
      byFrame.set(currentFrame, list);
    }

    for (const child of node.childrenNodes || []) {
      walk(child, currentFrame);
    }
  }

  walk(root, initialFrameToken);
  return byFrame;
}

function filterActionableElements(
  apc: AnnotatedPageContent,
  dom: DOMSnapshotIndex,
): FilteredElement[] {
  if (!apc.rootNode) return [];
  const mainFrameToken = apc.mainFrameData?.documentIdentifier?.serializedToken || 'main';
  const overlaysByFrame = collectOverlaysByFrame(apc.rootNode, mainFrameToken, dom);
  const labelsByTargetKey = collectScopedLabels(apc.rootNode, mainFrameToken);
  const results: FilteredElement[] = [];

  function walk(node: ContentNode, frameToken: string): void {
    const attrs = node.contentAttributes;
    if (!attrs || attrs.isAdRelated) return;

    let currentFrame = frameToken;
    if (attrs.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME) {
      if (attrs.contentData.case === 'iframeData' && attrs.contentData.value.data.case === 'frameData') {
        currentFrame =
          attrs.contentData.value.data.value.documentIdentifier?.serializedToken || currentFrame;
        for (const child of node.childrenNodes || []) {
          walk(child, currentFrame);
        }
      }
      return;
    }

    const ii = attrs.interactionInfo;
    const fc = attrs.contentData.case === 'formControlData' ? attrs.contentData.value : undefined;
    const anchor = attrs.contentData.case === 'anchorData' ? attrs.contentData.value : undefined;
    const reasons = ii?.clickabilityReasons || [];
    const disabledReasons = ii?.interactionDisabledReasons || [];

    // Require an actual interactive signal so non-interactive `pointer-events: none` /
    // `aria-hidden` containers are not misclassified as blocked controls.
    const isCandidate = Boolean(
      fc ||
        anchor ||
        ii?.isTabbable ||
        ii?.isFocusable ||
        reasons.length > 0,
    );

    if (isCandidate) {
      const domNode = dom.getForContentNode(node);
      const vis = attrs.geometry?.visibleBoundingBox;
      const hasVisibleBox = Boolean(vis && vis.width > 0 && vis.height > 0);
      const zOrder = ii?.documentScopedZOrder ?? 0;

      let occludedBy: string | undefined;
      if (vis && hasVisibleBox) {
        const area = vis.width * vis.height;
        const frameOverlays = overlaysByFrame.get(currentFrame) || [];
        for (const overlay of frameOverlays) {
          if (overlay.zOrder > zOrder && rectsOverlapArea(vis, overlay.rect) / area >= 0.5) {
            occludedBy = overlay.label;
            break;
          }
        }
      }

      const hasPrimarySignal = reasons.some(r => PRIMARY_CLICK_REASONS.has(r)) || Boolean(fc || anchor);
      const hasOnlyHoverSignal =
        !hasPrimarySignal && reasons.length > 0 && reasons.every(r => HOVER_ONLY_REASONS.has(r));

      const disabledLabels = disabledReasons.map(r => InteractionDisabledReason[r] || String(r));
      if (!hasVisibleBox && !disabledLabels.includes('EMPTY_VISIBLE_BOX')) {
        disabledLabels.push('EMPTY_VISIBLE_BOX');
      }
      if (occludedBy) {
        disabledLabels.push(`OCCLUDED_BY(${occludedBy})`);
      }

      const isHardOrAdvisoryBlocked = Boolean(
        ii?.isDisabled ||
          disabledReasons.length > 0 ||
          !hasVisibleBox ||
          occludedBy,
      );

      const category: ElementCategory = isHardOrAdvisoryBlocked
        ? 'blocked'
        : hasOnlyHoverSignal
          ? 'hoverOnly'
          : 'actionable';

      const associatedLabel = attrs.commonAncestorDomNodeId
        ? labelsByTargetKey.get(`${currentFrame}:${attrs.commonAncestorDomNodeId}`)
        : undefined;
      const label = (
        attrs.label ||
        associatedLabel ||
        extractLabelText(node) ||
        fc?.placeholder ||
        fc?.fieldName ||
        ''
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 70);

      let range: FilteredElement['range'];
      if (attrs.rangeData) {
        const rd = attrs.rangeData;
        range = {
          min: isFieldSet(rd, RangeDataSchema.field.minValue) ? rd.minValue : undefined,
          max: isFieldSet(rd, RangeDataSchema.field.maxValue) ? rd.maxValue : undefined,
          current: isFieldSet(rd, RangeDataSchema.field.currentValue) ? rd.currentValue : undefined,
          step: isFieldSet(rd, RangeDataSchema.field.step) ? rd.step : undefined,
        };
      }

      const redaction =
        attrs.redactionDecision !== RedactionDecision.NO_REDACTION_NECESSARY
          ? RedactionDecision[attrs.redactionDecision] || String(attrs.redactionDecision)
          : undefined;

      results.push({
        category,
        frameToken: currentFrame,
        tag: domNode?.nodeName.toLowerCase() || 'node',
        id: domNode?.getAttribute('id') || undefined,
        testId: domNode?.getAttribute('data-testid') || undefined,
        label,
        attributeType: (ContentAttributeType[attrs.attributeType] || 'UNKNOWN').replace(
          /^CONTENT_ATTRIBUTE_/,
          '',
        ),
        controlType: fc ? FormControlType[fc.formControlType] || String(fc.formControlType) : undefined,
        clickabilityReasons: reasons.map(r => ClickabilityReason[r] || String(r)),
        disabledReasons: disabledLabels,
        occludedBy,
        redaction,
        isTabbable: Boolean(ii?.isTabbable),
        isFocusable: Boolean(ii?.isFocusable),
        zOrder,
        center:
          vis && hasVisibleBox
            ? {x: Math.round(vis.x + vis.width / 2), y: Math.round(vis.y + vis.height / 2)}
            : undefined,
        visibleRect: vis && hasVisibleBox ? {x: vis.x, y: vis.y, width: vis.width, height: vis.height} : undefined,
        range,
      });

      // Do not walk shadow-DOM children inside form controls (avoids duplicate EDITABLE entries)
      if (fc) return;
    }

    for (const child of node.childrenNodes || []) {
      walk(child, currentFrame);
    }
  }

  walk(apc.rootNode, mainFrameToken);
  return results;
}

const DEMO_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Actionable Elements Filter Demo</title>
  <style>
    .fixed-banner { position: fixed; top: 8px; left: 8px; width: 220px; height: 44px; background: #fee; z-index: 50; }
    .covered-cta { position: fixed; top: 12px; left: 16px; width: 140px; height: 32px; z-index: 10; }
    .hud-passthrough { position: fixed; inset: 0; pointer-events: none; z-index: 100; }
    .hover-chip:hover { text-decoration: underline; }
    .not-allowed { cursor: not-allowed; }
    .pe-none { pointer-events: none; }
    .clipped { max-height: 0; overflow: hidden; }
  </style>
</head>
<body>
  <div id="cookie-banner" class="fixed-banner">Cookie Banner</div>
  <button id="covered-btn" class="covered-cta" type="button">Covered CTA</button>
  <div class="hud-passthrough">Non-interactive HUD overlay</div>

  <main style="margin-top: 72px;">
    <h1>Controls Matrix</h1>
    <button id="primary-save" type="button">Save Changes</button>
    <a href="/docs">Documentation</a>
    <div id="div-click" style="cursor: pointer" onclick="console.log(1)">Fake Div Button</div>
    <span class="hover-chip">Hover Tooltip Trigger</span>
    <button id="soft-disabled" class="not-allowed" type="button">Soft Disabled (cursor)</button>
    <button id="pe-disabled" class="pe-none" type="button">Pointer Events None</button>
    <div class="clipped"><button id="clipped-btn" type="button">Hidden Offscreen</button></div>
    <label>Volume <input id="volume" type="range" min="0" max="100" step="5" value="40" /></label>
    <label for="pin">PIN</label>
    <input id="pin" type="password" value="1234" />
  </main>
</body>
</html>`;

function printUsage(): void {
  console.log(`Usage: node packages/apc/examples/actionable-elements.ts [<url>] [options]

Options:
  --json             Output filtered controls as JSON
  --include-blocked  Include hoverOnly and blocked controls when passing a URL
  -h, --help         Show this help message`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    return;
  }

  let urlArg: string | undefined;
  let wantJson = false;
  let hasIncludeBlocked = false;

  for (const arg of args) {
    if (arg === '--json') {
      wantJson = true;
    } else if (arg === '--include-blocked') {
      hasIncludeBlocked = true;
    } else if (arg.startsWith('http://') || arg.startsWith('https://') || arg.startsWith('file://')) {
      urlArg = arg;
    } else {
      console.error(`Unknown argument: ${arg}`);
      printUsage();
      process.exitCode = 1;
      return;
    }
  }

  const includeBlocked = hasIncludeBlocked || !urlArg;
  const browser = await launchChromium();
  try {
    const page = await browser.newPage({viewport: {width: 1280, height: 800}});
    const client = await page.context().newCDPSession(page);

    if (urlArg) {
      await gotoUrl(page, urlArg);
    } else {
      await page.setContent(DEMO_HTML, {waitUntil: 'load'});
    }

    const {apc, dom} = await captureApc(page, client, true);
    if (!apc.rootNode) {
      console.log('No rootNode returned.');
      return;
    }

    const all = filterActionableElements(apc, dom);
    const output = includeBlocked ? all : all.filter(item => item.category === 'actionable');

    if (wantJson) {
      console.log(JSON.stringify(output, null, 2));
      return;
    }

    for (const group of ['actionable', 'hoverOnly', 'blocked'] as const) {
      const items = output.filter(item => item.category === group);
      if (items.length === 0) continue;
      console.log(`\n=== ${group.toUpperCase()} (${items.length}) ===`);
      for (const item of items) {
        const selector = item.id ? `${item.tag}#${item.id}` : item.tag;
        const coords = item.center ? `@(${item.center.x},${item.center.y})` : '(no rect)';
        const extras: string[] = [];
        extras.push(`tabbable=${item.isTabbable}`);
        if (item.clickabilityReasons.length > 0) extras.push(`reasons=[${item.clickabilityReasons.join(',')}]`);
        if (item.disabledReasons.length > 0) extras.push(`blocked=[${item.disabledReasons.join(',')}]`);
        if (item.redaction) extras.push(`redaction=${item.redaction}`);
        if (item.range) extras.push(`range=${JSON.stringify(item.range)}`);
        console.log(`- ${selector} "${item.label}" ${coords} ${extras.join(' ')}`);
      }
    }
  } finally {
    await browser.close();
  }
}

await main();
