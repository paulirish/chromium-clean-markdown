import fs from 'node:fs';
import {
  AnnotatedRole,
  ClickabilityReason,
  ContentAttributeType,
  InteractionDisabledReason,
  decodeAnnotatedPageContent,
  extractAllText,
  indexDomSnapshot,
} from 'chromium-annotated-page-content';
import type {
  AnnotatedPageContent,
  ContentNode,
  DOMSnapshot,
  DOMSnapshotIndex,
} from 'chromium-annotated-page-content';
import {captureApc, collectScopedLabels, extractLabelText, gotoUrl, launchChromium} from './_cdp.ts';

interface SemanticNode {
  key: string;
  attributeType: string;
  roles: string[];
  label: string;
  isTabbable: boolean;
  isFocusable: boolean;
  isDisabled: boolean;
  clickability: string[];
  disabledReasons: string[];
  isVisible: boolean;
}

interface SemanticSummary {
  landmarks: string[];
  tabOrder: SemanticNode[];
  nodesByKey: Map<string, SemanticNode>;
}

function attrTypeName(type: ContentAttributeType): string {
  return (ContentAttributeType[type] || 'UNKNOWN').replace(/^CONTENT_ATTRIBUTE_/, '');
}

function roleNames(roles: readonly AnnotatedRole[] | undefined): string[] {
  return (roles || []).map(r => AnnotatedRole[r] || String(r)).sort();
}

function clickReasonNames(reasons: readonly ClickabilityReason[] | undefined): string[] {
  return (reasons || []).map(r => ClickabilityReason[r] || String(r)).sort();
}

function disabledReasonNames(reasons: readonly InteractionDisabledReason[] | undefined): string[] {
  return (reasons || []).map(r => InteractionDisabledReason[r] || String(r)).sort();
}

function isInteractiveControl(node: ContentNode): boolean {
  const attrs = node.contentAttributes;
  if (!attrs || attrs.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_IFRAME) return false;
  const ii = attrs.interactionInfo;
  return Boolean(
    attrs.contentData.case === 'formControlData' ||
      attrs.contentData.case === 'anchorData' ||
      ii?.isTabbable ||
      ii?.isFocusable ||
      (ii?.clickabilityReasons?.length ?? 0) > 0,
  );
}

function stableNodeKey(
  node: ContentNode,
  frameToken: string,
  label: string,
  dom: DOMSnapshotIndex | undefined,
  seenCounts: Map<string, number>,
): string {
  const attrs = node.contentAttributes;
  const domNode = dom ? dom.getForContentNode(node) : undefined;
  const testId = domNode?.getAttribute('data-testid');
  const id = domNode?.getAttribute('id');
  const fc = attrs?.contentData.case === 'formControlData' ? attrs.contentData.value : undefined;
  const anchor = attrs?.contentData.case === 'anchorData' ? attrs.contentData.value : undefined;

  let base: string;
  if (testId) {
    base = `${frameToken}:testid:${testId}`;
  } else if (id) {
    base = `${frameToken}:id:${id}`;
  } else if (fc?.fieldName) {
    base = `${frameToken}:field:${fc.fieldName}`;
  } else if (anchor?.url) {
    base = `${frameToken}:link:${anchor.url}`;
  } else {
    base = `${frameToken}:${attrTypeName(attrs?.attributeType ?? ContentAttributeType.CONTENT_ATTRIBUTE_UNKNOWN)}:${label.slice(0, 60)}`;
  }

  const count = (seenCounts.get(base) || 0) + 1;
  seenCounts.set(base, count);
  return count === 1 ? base : `${base}#${count}`;
}

function summarize(apc: AnnotatedPageContent, dom?: DOMSnapshotIndex): SemanticSummary {
  const landmarks: string[] = [];
  const tabOrder: SemanticNode[] = [];
  const nodesByKey = new Map<string, SemanticNode>();
  const seenCounts = new Map<string, number>();

  const mainFrameToken = apc.mainFrameData?.documentIdentifier?.serializedToken || 'main';
  const labelsByTargetKey = collectScopedLabels(apc.rootNode, mainFrameToken);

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

    const roles = roleNames(attrs.annotatedRoles);
    const isHeading = attrs.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_HEADING;
    const isDialog = attrs.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_DIALOG_MODAL;
    const isTable = attrs.attributeType === ContentAttributeType.CONTENT_ATTRIBUTE_TABLE;

    // Compare structural landmarks by presence/headings instead of full body copy snippets,
    // so prose edits inside <main> don't look like missing landmarks.
    if (roles.includes('MAIN') || roles.includes('NAV') || roles.includes('ASIDE')) {
      for (const r of roles) {
        if (r === 'MAIN' || r === 'NAV' || r === 'ASIDE') landmarks.push(`${currentFrame}:ROLE:${r}`);
      }
    } else if (isHeading || isDialog || isTable) {
      const headingLabel = (attrs.label || extractAllText(node)).replace(/\s+/g, ' ').trim().slice(0, 70);
      if (headingLabel) landmarks.push(`${attrTypeName(attrs.attributeType)}:${headingLabel}`);
    }

    if (isInteractiveControl(node)) {
      const ii = attrs.interactionInfo;
      const vis = attrs.geometry?.visibleBoundingBox;
      const fc = attrs.contentData.case === 'formControlData' ? attrs.contentData.value : undefined;
      const domId = attrs.commonAncestorDomNodeId;
      const associatedLabel = domId ? labelsByTargetKey.get(`${currentFrame}:${domId}`) : undefined;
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
        .slice(0, 80);

      const item: SemanticNode = {
        key: stableNodeKey(node, currentFrame, label, dom, seenCounts),
        attributeType: attrTypeName(attrs.attributeType),
        roles,
        label,
        isTabbable: Boolean(ii?.isTabbable),
        isFocusable: Boolean(ii?.isFocusable),
        isDisabled: Boolean(ii?.isDisabled),
        clickability: clickReasonNames(ii?.clickabilityReasons),
        disabledReasons: disabledReasonNames(ii?.interactionDisabledReasons),
        isVisible: Boolean(vis && vis.width > 0 && vis.height > 0),
      };
      nodesByKey.set(item.key, item);
      if (item.isTabbable) tabOrder.push(item);

      // Avoid duplicate entries for shadow-DOM text editor nodes inside <input>
      if (fc) return;
    }

    for (const child of node.childrenNodes || []) {
      walk(child, currentFrame);
    }
  }

  if (apc.rootNode) walk(apc.rootNode, mainFrameToken);
  return {landmarks, tabOrder, nodesByKey};
}

interface RegressionResult {
  regressions: string[];
  changes: string[];
}

function diffSemantic(baseline: SemanticSummary, candidate: SemanticSummary): RegressionResult {
  const regressions: string[] = [];
  const changes: string[] = [];

  // 1. Landmark & heading changes
  const baseLandmarks = new Set(baseline.landmarks);
  const candLandmarks = new Set(candidate.landmarks);
  for (const lm of baseline.landmarks) {
    if (!candLandmarks.has(lm)) {
      changes.push(`- Landmark/section removed: ${lm}`);
      if (lm.includes(':ROLE:MAIN') || lm.startsWith('HEADING:')) {
        regressions.push(`Missing landmark/heading: ${lm}`);
      }
    }
  }
  for (const lm of candidate.landmarks) {
    if (!baseLandmarks.has(lm)) {
      changes.push(`+ Landmark/section added: ${lm}`);
    }
  }

  // 2. Interactive & actionability contracts
  for (const [key, prev] of baseline.nodesByKey) {
    const next = candidate.nodesByKey.get(key);
    if (!next) {
      changes.push(`- Control removed: [${key}] "${prev.label}"`);
      regressions.push(`Control removed: [${key}] "${prev.label}"`);
      continue;
    }

    if (prev.label && !next.label) {
      const msg = `[${key}] lost accessible label (was "${prev.label}")`;
      changes.push(`! ${msg}`);
      regressions.push(msg);
    } else if (prev.label !== next.label) {
      changes.push(`~ [${key}] label: "${prev.label}" -> "${next.label}"`);
    }

    if (!prev.isDisabled && next.isDisabled) {
      const msg = `[${key}] "${next.label}" became disabled (isDisabled: false -> true)`;
      changes.push(`! ${msg}`);
      regressions.push(msg);
    }

    if (prev.isTabbable && !next.isTabbable) {
      const msg = `[${key}] "${next.label}" lost keyboard tabbability (isTabbable: true -> false)`;
      changes.push(`! ${msg}`);
      regressions.push(msg);
    }

    const newDisables = next.disabledReasons.filter(r => !prev.disabledReasons.includes(r));
    if (newDisables.length > 0) {
      const msg = `[${key}] "${next.label}" gained disabled reasons: ${newDisables.join(', ')}`;
      changes.push(`! ${msg}`);
      regressions.push(msg);
    }

    if (prev.isVisible && !next.isVisible) {
      const msg = `[${key}] "${next.label}" became zero-size / invisible in viewport`;
      changes.push(`! ${msg}`);
      regressions.push(msg);
    }

    const prevClick = prev.clickability.join(',');
    const nextClick = next.clickability.join(',');
    if (prevClick !== nextClick) {
      changes.push(`~ [${key}] "${next.label}" clickabilityReasons: [${prevClick}] -> [${nextClick}]`);
    }
  }

  for (const [key, next] of candidate.nodesByKey) {
    if (!baseline.nodesByKey.has(key)) {
      changes.push(`+ Control added: [${key}] "${next.label}"`);
    }
  }

  // 3. Tab order sequence comparison
  const prevTabKeys = baseline.tabOrder.map(n => n.key);
  const nextTabKeys = candidate.tabOrder.map(n => n.key);
  if (prevTabKeys.join('|') !== nextTabKeys.join('|')) {
    changes.push(`~ Tab order changed:\n    before: ${prevTabKeys.join(' -> ')}\n    after:  ${nextTabKeys.join(' -> ')}`);
  }

  return {regressions, changes};
}

const BASELINE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checkout</title></head>
<body>
  <main>
    <h1>Order Summary</h1>
    <p>Original shipping notice text before copy edit.</p>
    <div class="actions">
      <button data-testid="export-btn" type="button">Export CSV</button>
      <button data-testid="checkout-btn" type="button">Checkout</button>
      <button data-testid="details-toggle" aria-expanded="false" type="button">Details</button>
    </div>
  </main>
</body>
</html>`;

// Candidate intentionally adds nested <div> wrapper + utility class churn + prose edit (should be ignored)
// alongside two real regressions:
// 1. `export-btn` refactored from <button> to <div onclick> (loses isTabbable!)
// 2. `checkout-btn` clipped by max-height:0; overflow:hidden (becomes VISUALLY_UNREACHABLE!)
const CANDIDATE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Checkout</title></head>
<body>
  <div class="tw-shell tw-p-4">
    <main class="tw-card tw-flex-col">
      <div class="tw-header"><h1>Order Summary</h1></div>
      <p>Updated promotional copy that should NOT break landmark matching.</p>
      <div class="tw-actions-wrapper">
        <div data-testid="export-btn" style="cursor: pointer" onclick="console.log('export')">Export CSV</div>
        <div style="max-height: 0; overflow: hidden;">
          <button data-testid="checkout-btn" type="button">Checkout</button>
        </div>
        <button data-testid="details-toggle" aria-expanded="true" type="button">Details</button>
      </div>
    </main>
  </div>
</body>
</html>`;

function readFlag(args: readonly string[], name: string): {present: boolean; value?: string} {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === name) {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing value for ${name}`);
      }
      return {present: true, value: next};
    }
    if (arg.startsWith(`${name}=`)) {
      return {present: true, value: arg.slice(name.length + 1)};
    }
  }
  return {present: false};
}

function parseJsonCapture(raw: string, filePath: string): {apc: AnnotatedPageContent; dom?: DOMSnapshotIndex} {
  const parsed: object = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || !('content' in parsed) || typeof parsed.content !== 'string') {
    throw new Error(
      `Invalid capture JSON in ${filePath}: expected { "content": "<base64>", "domSnapshot"?: ... }`,
    );
  }
  const record = parsed as {content: string; domSnapshot?: DOMSnapshot};
  return {
    apc: decodeAnnotatedPageContent(record.content),
    dom: record.domSnapshot ? indexDomSnapshot(record.domSnapshot) : undefined,
  };
}

async function loadInput(target: string): Promise<{apc: AnnotatedPageContent; dom?: DOMSnapshotIndex}> {
  if (target.startsWith('http://') || target.startsWith('https://') || target.startsWith('file://')) {
    const browser = await launchChromium();
    try {
      const page = await browser.newPage({viewport: {width: 1280, height: 800}});
      const client = await page.context().newCDPSession(page);
      await gotoUrl(page, target);
      const cap = await captureApc(page, client);
      return {apc: cap.apc, dom: cap.dom};
    } finally {
      await browser.close();
    }
  }
  const raw = fs.readFileSync(target, 'utf8').trim();
  if (raw.startsWith('{')) {
    return parseJsonCapture(raw, target);
  }
  return {apc: decodeAnnotatedPageContent(raw)};
}

function printUsage(): void {
  console.log(`Usage: node packages/apc/examples/semantic-diff.ts [options]

Options:
  --baseline <url-or-file>   Baseline URL, base64 .b64 file, or { "content", "domSnapshot" } JSON
  --candidate <url-or-file>  Candidate URL, base64 .b64 file, or { "content", "domSnapshot" } JSON
  --fail-on-regression       Exit with code 1 if regressions are detected
  -h, --help                 Show this help message

Without --baseline/--candidate, runs the built-in wrapper-churn + regression demo.`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printUsage();
    return;
  }

  const baselineFlag = readFlag(args, '--baseline');
  const candidateFlag = readFlag(args, '--candidate');
  if (baselineFlag.present !== candidateFlag.present) {
    console.error('Both --baseline and --candidate must be provided together.');
    process.exitCode = 1;
    return;
  }

  let baseline: SemanticSummary;
  let candidate: SemanticSummary;

  if (baselineFlag.value && candidateFlag.value) {
    const [b, c] = await Promise.all([loadInput(baselineFlag.value), loadInput(candidateFlag.value)]);
    baseline = summarize(b.apc, b.dom);
    candidate = summarize(c.apc, c.dom);
  } else {
    const browser = await launchChromium();
    try {
      const page = await browser.newPage({viewport: {width: 1280, height: 800}});
      const client = await page.context().newCDPSession(page);

      await page.setContent(BASELINE_HTML, {waitUntil: 'load'});
      const bCap = await captureApc(page, client);
      baseline = summarize(bCap.apc, bCap.dom);

      await page.setContent(CANDIDATE_HTML, {waitUntil: 'load'});
      const cCap = await captureApc(page, client);
      candidate = summarize(cCap.apc, cCap.dom);
    } finally {
      await browser.close();
    }
  }

  const {regressions, changes} = diffSemantic(baseline, candidate);
  console.log('=== Semantic & Actionability Diff ===');
  for (const line of changes) {
    console.log(line);
  }

  console.log(`\nRegressions detected: ${regressions.length}`);
  if (regressions.length > 0 && args.includes('--fail-on-regression')) {
    process.exitCode = 1;
  }
}

await main();
