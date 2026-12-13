import type {Protocol} from 'devtools-protocol';
import type {ContentNode} from './proto/common_quality_data_pb.js';

export type DOMSnapshotNodeTree = Pick<
  Protocol.DOMSnapshot.NodeTreeSnapshot,
  'parentIndex' | 'nodeType' | 'nodeName' | 'nodeValue' | 'backendNodeId' | 'attributes'
>;

export interface DOMSnapshotDocument
  extends Partial<Omit<Protocol.DOMSnapshot.DocumentSnapshot, 'nodes'>> {
  nodes: DOMSnapshotNodeTree;
}

export interface DOMSnapshot {
  documents: DOMSnapshotDocument[];
  strings: Protocol.DOMSnapshot.CaptureSnapshotResponse['strings'];
}

export interface DOMNodeSnapshot {
  /** CDP backend DOM node ID (`commonAncestorDomNodeId` in APC), or `0` if unavailable. */
  readonly backendNodeId: number;
  /** Uppercase DOM nodeName (e.g. `'PRE'`, `'CODE'`, `'BLOCKQUOTE'`, `'DIV'`). */
  readonly nodeName: string;
  /** Parent DOM node in the snapshot tree, if any. */
  readonly parent: DOMNodeSnapshot | undefined;
  /** Returns the attribute value for `name` (case-insensitive), if present. */
  getAttribute(name: string): string | undefined;
  /** Returns all attributes on this node as a plain object. */
  getAttributes(): Record<string, string>;
}

export interface DOMSnapshotIndex {
  /** All DOM nodes across all documents in the snapshot, in snapshot order. */
  readonly nodes: readonly DOMNodeSnapshot[];
  /** Look up a DOM node by its CDP `backendNodeId`. */
  get(backendNodeId: number): DOMNodeSnapshot | undefined;
  /** Look up the DOM node corresponding to an APC `ContentNode` via `commonAncestorDomNodeId`. */
  getForContentNode(node: ContentNode): DOMNodeSnapshot | undefined;
  /** Walk up from `target` (inclusive) and return the first node matching `tagNameOrPredicate`. */
  closest(
    target: number | ContentNode | DOMNodeSnapshot | undefined,
    tagNameOrPredicate: string | ((node: DOMNodeSnapshot) => boolean),
  ): DOMNodeSnapshot | undefined;
  /** Return the ancestor chain starting from `target` (inclusive) up to the document root. */
  ancestors(target: number | ContentNode | DOMNodeSnapshot | undefined): DOMNodeSnapshot[];
}

class DOMNode implements DOMNodeSnapshot {
  readonly backendNodeId: number;
  readonly nodeName: string;
  parent: DOMNodeSnapshot | undefined;
  readonly #attrPairs: number[] | undefined;
  readonly #strings: string[];

  constructor(
    backendNodeId: number,
    nodeName: string,
    parent: DOMNodeSnapshot | undefined,
    attrPairs: number[] | undefined,
    strings: string[],
  ) {
    this.backendNodeId = backendNodeId;
    this.nodeName = nodeName;
    this.parent = parent;
    this.#attrPairs = attrPairs;
    this.#strings = strings;
  }

  getAttribute(name: string): string | undefined {
    const attrPairs = this.#attrPairs;
    if (!attrPairs) return undefined;
    const strings = this.#strings;
    const target = name.toLowerCase();
    for (let i = 0; i < attrPairs.length; i += 2) {
      const attrName = strings[attrPairs[i]];
      if (attrName !== undefined && attrName.toLowerCase() === target) {
        return strings[attrPairs[i + 1]] ?? '';
      }
    }
    return undefined;
  }

  getAttributes(): Record<string, string> {
    const attrs: Record<string, string> = Object.create(null);
    const attrPairs = this.#attrPairs;
    if (!attrPairs) return attrs;
    const strings = this.#strings;
    for (let i = 0; i < attrPairs.length; i += 2) {
      const attrName = strings[attrPairs[i]];
      if (attrName !== undefined && !Object.hasOwn(attrs, attrName)) {
        attrs[attrName] = strings[attrPairs[i + 1]] ?? '';
      }
    }
    return attrs;
  }
}

function resolveTarget(
  byBackendId: ReadonlyMap<number, DOMNodeSnapshot>,
  target: number | ContentNode | DOMNodeSnapshot | undefined,
): DOMNodeSnapshot | undefined {
  if (target == null) return undefined;
  if (typeof target === 'number') return byBackendId.get(target);
  if ('nodeName' in target) return target;
  const id = target.contentAttributes?.commonAncestorDomNodeId;
  return id === undefined ? undefined : byBackendId.get(id);
}

const VISITING = {} as DOMNode;

export function indexDomSnapshot(snapshot: DOMSnapshot): DOMSnapshotIndex {
  const strings = snapshot.strings ?? [];
  const byBackendId = new Map<number, DOMNodeSnapshot>();
  const allNodes: DOMNodeSnapshot[] = [];

  for (const doc of snapshot.documents ?? []) {
    const {nodes} = doc;
    if (!nodes) continue;

    const nodeNames = nodes.nodeName ?? [];
    const parentIndices = nodes.parentIndex ?? [];
    const backendNodeIds = nodes.backendNodeId ?? [];
    const attributes = nodes.attributes ?? [];
    const count = nodeNames.length;
    const resolved = Array.from<DOMNode | undefined>({length: count});
    const stack: number[] = [];

    for (let i = 0; i < count; i++) {
      if (!resolved[i]) {
        let cur: number | undefined = i;
        while (cur !== undefined && cur >= 0 && cur < count && !resolved[cur]) {
          resolved[cur] = VISITING;
          stack.push(cur);
          const p: number | undefined = parentIndices[cur];
          cur = p !== undefined && p >= 0 && p < count ? p : undefined;
        }

        while (stack.length > 0) {
          const idx = stack.pop()!;
          const parentIdx = parentIndices[idx];
          const rawParent =
            parentIdx !== undefined && parentIdx >= 0 && parentIdx < count
              ? resolved[parentIdx]
              : undefined;
          const parent = rawParent === VISITING ? undefined : rawParent;

          const nodeName = (strings[nodeNames[idx]] ?? '').toUpperCase();
          const bid = backendNodeIds[idx] ?? 0;
          const node = new DOMNode(bid, nodeName, parent, attributes[idx], strings);

          resolved[idx] = node;
          if (bid > 0) {
            byBackendId.set(bid, node);
          }
        }
      }

      const node = resolved[i];
      if (node && node !== VISITING) {
        allNodes.push(node);
      }
    }
  }

  return {
    nodes: allNodes,
    get(backendNodeId: number): DOMNodeSnapshot | undefined {
      return byBackendId.get(backendNodeId);
    },
    getForContentNode(node: ContentNode): DOMNodeSnapshot | undefined {
      const id = node.contentAttributes?.commonAncestorDomNodeId;
      return id === undefined ? undefined : byBackendId.get(id);
    },
    closest(
      target: number | ContentNode | DOMNodeSnapshot | undefined,
      tagNameOrPredicate: string | ((node: DOMNodeSnapshot) => boolean),
    ): DOMNodeSnapshot | undefined {
      let current = resolveTarget(byBackendId, target);
      const predicate =
        typeof tagNameOrPredicate === 'string'
          ? (n: DOMNodeSnapshot) => n.nodeName === tagNameOrPredicate.toUpperCase()
          : tagNameOrPredicate;

      while (current) {
        if (predicate(current)) return current;
        current = current.parent;
      }
      return undefined;
    },
    ancestors(target: number | ContentNode | DOMNodeSnapshot | undefined): DOMNodeSnapshot[] {
      const chain: DOMNodeSnapshot[] = [];
      let current = resolveTarget(byBackendId, target);
      while (current) {
        chain.push(current);
        current = current.parent;
      }
      return chain;
    },
  };
}
