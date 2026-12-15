import {fromBinary} from '@bufbuild/protobuf';
import {
  AnnotatedPageContentSchema,
  AnnotatedRole,
} from './proto/common_quality_data_pb.js';
import type {AnnotatedPageContent, ContentNode} from './proto/common_quality_data_pb.js';

export {indexDomSnapshot} from './dom_snapshot.ts';
export type {
  DOMNodeSnapshot,
  DOMSnapshot,
  DOMSnapshotDocument,
  DOMSnapshotIndex,
  DOMSnapshotNodeTree,
} from './dom_snapshot.ts';

// Re-export core AnnotatedPageContent schemas, enums, and types so callers
// can inspect decoded trees without importing internal proto paths.
export {
  AnchorDataSchema,
  AnchorRel,
  AnnotatedPageContentMode,
  AnnotatedPageContentSchema,
  AnnotatedPageContentVersion,
  AnnotatedRole,
  AriaAutocomplete,
  BoundingRectSchema,
  BoundingSizeSchema,
  CanvasDataSchema,
  ClickabilityReason,
  CoarseAutofillFieldType,
  ContentAttributeType,
  ContentAttributesSchema,
  ContentNodeSchema,
  CssPosition,
  DocumentIdentifierSchema,
  FormControlDataSchema,
  FormControlType,
  FormInfoSchema,
  FrameDataSchema,
  FrameInteractionInfoSchema,
  GeometrySchema,
  IframeDataSchema,
  ImageInfoSchema,
  InteractionDisabledReason,
  InteractionInfoSchema,
  MathDataSchema,
  MediaDataSchema,
  MediaDataType,
  MediaTranscriptSchema,
  PageInteractionInfoSchema,
  PaidContentMetadataSchema,
  PointSchema,
  RangeDataSchema,
  RedactionDecision,
  SVGRootDataSchema,
  ScriptToolAnnotationsSchema,
  ScriptToolResultSchema,
  ScriptToolSchema,
  ScrollerInfoSchema,
  SecurityOriginSchema,
  SelectOptionSchema,
  SelectionSchema,
  TableDataSchema,
  TableRowDataSchema,
  TableRowType,
  TextInfoSchema,
  TextSize,
  TextStyleSchema,
  VideoDataSchema,
} from './proto/common_quality_data_pb.js';

export type {
  AnchorData,
  AnnotatedPageContent,
  BoundingRect,
  BoundingSize,
  CanvasData,
  ContentAttributes,
  ContentNode,
  DocumentIdentifier,
  FormControlData,
  FormInfo,
  FrameData,
  FrameInteractionInfo,
  Geometry,
  IframeData,
  ImageInfo,
  InteractionInfo,
  MathData,
  MediaData,
  MediaTranscript,
  PageInteractionInfo,
  PaidContentMetadata,
  Point,
  RangeData,
  SVGRootData,
  ScriptTool,
  ScriptToolAnnotations,
  ScriptToolResult,
  ScrollerInfo,
  SecurityOrigin,
  SelectOption,
  Selection,
  TableData,
  TableRowData,
  TextInfo,
  TextStyle,
  VideoData,
} from './proto/common_quality_data_pb.js';

function normalizeBase64(input: string): string {
  const stripped = input.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = stripped.length % 4;
  if (pad === 1) {
    throw new Error('Invalid base64 input');
  }
  return pad === 0 ? stripped : stripped + '='.repeat(4 - pad);
}

type Uint8ArrayWithFromBase64 = Uint8ArrayConstructor & {
  fromBase64?: (input: string) => Uint8Array;
};

function base64ToBytes(base64: string): Uint8Array {
  const normalized = normalizeBase64(base64);
  const {fromBase64} = Uint8Array as Uint8ArrayWithFromBase64;
  if (typeof fromBase64 === 'function') {
    return fromBase64(normalized);
  }
  if (typeof Buffer !== 'undefined') {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
      throw new Error('Invalid base64 input');
    }
    return Buffer.from(normalized, 'base64');
  }
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Decode a `Page.getAnnotatedPageContent` payload from either a base64 string
 * or raw protobuf bytes into a typed `AnnotatedPageContent` message.
 */
export function decodeAnnotatedPageContent(input: string | Uint8Array): AnnotatedPageContent {
  const bytes = typeof input === 'string' ? base64ToBytes(input) : input;
  return fromBinary(AnnotatedPageContentSchema, bytes);
}

/**
 * Recursively concatenate all `textData.textContent` strings within `node`.
 */
export function extractAllText(node: ContentNode): string {
  let text = '';
  const attrs = node.contentAttributes;
  if (attrs?.contentData.case === 'textData') {
    text += attrs.contentData.value.textContent || '';
  }
  if (node.childrenNodes) {
    for (const child of node.childrenNodes) {
      text += extractAllText(child);
    }
  }
  return text;
}

/**
 * Return the first descendant (depth-first, including `node`) carrying any of `roles`.
 */
export function findNodeByRoles(node: ContentNode, roles: readonly AnnotatedRole[]): ContentNode | null {
  const attrs = node.contentAttributes;
  if (attrs?.annotatedRoles) {
    for (const role of roles) {
      if (attrs.annotatedRoles.includes(role)) {
        return node;
      }
    }
  }
  if (node.childrenNodes) {
    for (const child of node.childrenNodes) {
      const found = findNodeByRoles(child, roles);
      if (found) return found;
    }
  }
  return null;
}

/**
 * Collect all nodes (including `node`) carrying `role` in depth-first order.
 */
export function findNodesByRole(
  node: ContentNode,
  role: AnnotatedRole,
  matches: ContentNode[] = [],
): ContentNode[] {
  if (node.contentAttributes?.annotatedRoles?.includes(role)) {
    matches.push(node);
  }
  for (const child of node.childrenNodes || []) {
    findNodesByRole(child, role, matches);
  }
  return matches;
}

/**
 * Isolate the primary content root (`MAIN` or `ARTICLE` landmark) when it
 * holds at least half of the page's text; otherwise return `root` so small
 * promo shells or inline `<article>` cards do not truncate the document.
 */
export function findContentRoot(root: ContentNode): ContentNode {
  const textLength = (node: ContentNode) => extractAllText(node).length;
  const largestNodeWithRole = (role: AnnotatedRole): ContentNode | null => {
    return findNodesByRole(root, role)
      .reduce<ContentNode | null>((largest, candidate) => {
        return !largest || textLength(candidate) > textLength(largest) ? candidate : largest;
      }, null);
  };
  const dominatesPage = (node: ContentNode | null): node is ContentNode =>
    !!node && textLength(node) >= textLength(root) / 2;

  const largestMain = largestNodeWithRole(AnnotatedRole.MAIN);
  if (dominatesPage(largestMain)) return largestMain;

  const largestArticle = largestNodeWithRole(AnnotatedRole.ARTICLE);
  return dominatesPage(largestArticle) ? largestArticle : root;
}
