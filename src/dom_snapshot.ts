import {indexDomSnapshot} from 'chromium-annotated-page-content';
import type {DOMNodeSnapshot, DOMSnapshot} from 'chromium-annotated-page-content';

export type {DOMSnapshot, DOMSnapshotDocument, DOMSnapshotNodeTree} from 'chromium-annotated-page-content';

export interface PreSemantics {
  language?: string;
  hasCodeLang?: boolean;
}

export interface NodeSemantics {
  pre?: PreSemantics;
  inlineCode: boolean;
  blockquoteIds: readonly number[];
}

const ROOT_SEMANTICS: NodeSemantics = {inlineCode: false, blockquoteIds: []};
const LANGUAGE_CLASS_RE = /\b(?:language|lang)-([a-zA-Z0-9_+#.-]+)\b/i;

function extractLanguage(domNode: DOMNodeSnapshot): string | undefined {
  const className = domNode.getAttribute('class');
  if (!className) return undefined;
  const match = LANGUAGE_CLASS_RE.exec(className);
  return match ? match[1].toLowerCase() : undefined;
}

export function indexMarkdownDomSemantics(snapshot: DOMSnapshot): ReadonlyMap<number, NodeSemantics> {
  const domIndex = indexDomSnapshot(snapshot);
  const byDomNode = new Map<DOMNodeSnapshot, NodeSemantics>();
  const byBackendId = new Map<number, NodeSemantics>();
  const stack: DOMNodeSnapshot[] = [];
  let nextBlockquoteId = 1;

  for (const rootNode of domIndex.nodes) {
    let cur: DOMNodeSnapshot | undefined = rootNode;
    while (cur && !byDomNode.has(cur)) {
      stack.push(cur);
      cur = cur.parent;
    }

    while (stack.length > 0) {
      const domNode = stack.pop()!;
      const parent = domNode.parent ? (byDomNode.get(domNode.parent) ?? ROOT_SEMANTICS) : ROOT_SEMANTICS;
      const tag = domNode.nodeName;
      const pre = parent.pre ?? (tag === 'PRE' ? {} : undefined);
      const inlineCode = !pre && (parent.inlineCode || tag === 'CODE');
      const blockquoteIds =
        tag === 'BLOCKQUOTE' ? [...parent.blockquoteIds, nextBlockquoteId++] : parent.blockquoteIds;

      if (pre && (tag === 'CODE' || tag === 'PRE')) {
        const lang = extractLanguage(domNode);
        if (lang && (tag === 'CODE' ? !pre.hasCodeLang : !pre.language)) {
          pre.language = lang;
          if (tag === 'CODE') pre.hasCodeLang = true;
        }
      }

      const sem: NodeSemantics = {pre, inlineCode, blockquoteIds};
      byDomNode.set(domNode, sem);

      if (domNode.backendNodeId > 0 && (pre || inlineCode || blockquoteIds.length > 0)) {
        byBackendId.set(domNode.backendNodeId, sem);
      }
    }
  }

  return byBackendId;
}
