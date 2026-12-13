import test from 'node:test';
import assert from 'node:assert';
import {fromJson, toBinary} from '@bufbuild/protobuf';
import {
  AnnotatedPageContentSchema,
  AnnotatedRole,
  ContentAttributeType,
  decodeAnnotatedPageContent,
  extractAllText,
  findContentRoot,
  findNodeByRoles,
  findNodesByRole,
  indexDomSnapshot,
} from '../src/index.ts';
import type {Protocol} from 'devtools-protocol';
import type {ContentNode, DOMSnapshot} from '../src/index.ts';
import {PageContextSchema} from '../src/proto.ts';

type AssertAssignable<T, _U extends T> = true;
const _cdpDomSnapshotIsAssignable: AssertAssignable<
  DOMSnapshot,
  Protocol.DOMSnapshot.CaptureSnapshotResponse
> = true;
void _cdpDomSnapshotIsAssignable;

test('decodeAnnotatedPageContent decodes base64, base64url, and Uint8Array', () => {
  const payload = fromJson(AnnotatedPageContentSchema, {
    version: 1,
    mainFrameData: {
      url: 'https://example.com',
      title: 'Example',
    },
    rootNode: {
      childrenNodes: [
        {
          contentAttributes: {
            attributeType: ContentAttributeType.CONTENT_ATTRIBUTE_TEXT,
            textData: {textContent: 'Hello APC??~~'},
          },
        },
      ],
    },
  });

  const bytes = toBinary(AnnotatedPageContentSchema, payload);
  const base64 = Buffer.from(bytes).toString('base64');
  const base64url = Buffer.from(bytes).toString('base64url');

  const fromBytes = decodeAnnotatedPageContent(bytes);
  const fromBase64 = decodeAnnotatedPageContent(`  ${base64}\n`);
  const fromBase64Url = decodeAnnotatedPageContent(base64url);

  assert.strictEqual(fromBytes.mainFrameData?.title, 'Example');
  assert.strictEqual(fromBase64.mainFrameData?.url, 'https://example.com');
  assert.strictEqual(extractAllText(fromBase64.rootNode!), 'Hello APC??~~');
  assert.strictEqual(extractAllText(fromBase64Url.rootNode!), 'Hello APC??~~');
  assert.throws(() => decodeAnnotatedPageContent('not!valid!base64'));
});

test('tree helpers isolate dominant content root and find roles', () => {
  const articleCard = {
    childrenNodes: [{
      childrenNodes: [],
      contentAttributes: {contentData: {case: 'textData', value: {textContent: 'Short card'}}},
    }],
    contentAttributes: {annotatedRoles: [AnnotatedRole.ARTICLE], contentData: {case: undefined}},
  } as unknown as ContentNode;

  const main = {
    childrenNodes: [{
      childrenNodes: [],
      contentAttributes: {contentData: {case: 'textData', value: {textContent: 'Primary page content '.repeat(5)}}},
    }],
    contentAttributes: {annotatedRoles: [AnnotatedRole.MAIN], contentData: {case: undefined}},
  } as unknown as ContentNode;

  const root = {
    childrenNodes: [articleCard, main],
    contentAttributes: {contentData: {case: undefined}},
  } as unknown as ContentNode;

  assert.strictEqual(findContentRoot(root), main);
  assert.deepStrictEqual(findNodesByRole(root, AnnotatedRole.ARTICLE), [articleCard]);
  assert.strictEqual(findNodeByRoles(root, [AnnotatedRole.MAIN]), main);
});

test('indexDomSnapshot correlates ContentNode to DOM ancestors and attributes in snapshot order', () => {
  // Node order intentionally puts child (index 0) before parent (index 2) to test out-of-order parentIndex
  const snapshot: DOMSnapshot = {
    strings: ['BODY', 'PRE', 'CODE', 'class', 'language-ts highlight', 'data-test', '1'],
    documents: [
      {
        nodes: {
          parentIndex: [1, 2, -1],
          nodeName: [2, 1, 0],
          backendNodeId: [103, 0, 101],
          attributes: [
            [3, 4, 5, 6],
            [],
            [],
          ],
        },
      },
    ],
  };

  const index = indexDomSnapshot(snapshot);
  assert.deepStrictEqual(index.nodes.map(n => n.nodeName), ['CODE', 'PRE', 'BODY']);

  const contentNode = {
    childrenNodes: [],
    contentAttributes: {commonAncestorDomNodeId: 103, contentData: {case: undefined}},
  } as unknown as ContentNode;

  const domNode = index.getForContentNode(contentNode);
  assert.ok(domNode);
  assert.strictEqual(domNode.nodeName, 'CODE');
  assert.strictEqual(domNode.getAttribute('CLASS'), 'language-ts highlight');
  assert.deepStrictEqual({...domNode.getAttributes()}, {
    class: 'language-ts highlight',
    'data-test': '1',
  });

  // Intermediate PRE had backendNodeId=0, yet parent chain still preserves it
  const closestPre = index.closest(contentNode, 'pre');
  assert.ok(closestPre);
  assert.strictEqual(closestPre.nodeName, 'PRE');

  const chain = index.ancestors(103).map(n => n.nodeName);
  assert.deepStrictEqual(chain, ['CODE', 'PRE', 'BODY']);
});

test('indexDomSnapshot handles deep DOM nesting without stack overflow', () => {
  const depth = 15000;
  const parentIndex = Array.from({length: depth}, (_, i) => i - 1);
  const nodeName = new Array(depth).fill(0);
  const backendNodeId = Array.from({length: depth}, (_, i) => i + 1);
  const index = indexDomSnapshot({
    strings: ['DIV'],
    documents: [{nodes: {parentIndex, nodeName, backendNodeId}}],
  });

  assert.strictEqual(index.nodes.length, depth);
  assert.strictEqual(index.ancestors(depth).length, depth);
});

test('./proto subpath exposes full common_quality_data schema', () => {
  assert.strictEqual(PageContextSchema.typeName, 'optimization_guide.proto.PageContext');
});
