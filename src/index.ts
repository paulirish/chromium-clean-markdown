#!/usr/bin/env node
import {decodeAnnotatedPageContent, convertToMarkdown, parseProtoToAST} from './decode.ts';
import type {AnnotatedPageContent} from 'chromium-annotated-page-content';
import {INLINE_CODE_CLOSE_MARKER, INLINE_CODE_OPEN_MARKER, PRE_CLOSE_MARKER, PRE_OPEN_MARKER} from './semantic_markers.ts';

export {decodeAnnotatedPageContent, convertToMarkdown, parseProtoToAST};
export type {ConvertToMarkdownOptions, DOMSnapshot, DOMSnapshotDocument, DOMSnapshotNodeTree} from './decode.ts';

export interface EvaluatablePage {
  evaluate<Arg>(pageFunction: (arg: Arg) => Promise<void> | void, arg: Arg): Promise<void>;
}

// AnnotatedPageContent has no semantic represnetation of these things. 
// But they are important enough that we gotta do this.
export async function injectSemanticMarkers(page: EvaluatablePage) {
  await page.evaluate(({
    preOpenMarker,
    preCloseMarker,
    inlineCodeOpenMarker,
    inlineCodeCloseMarker,
  }: {
    preOpenMarker: string;
    preCloseMarker: string;
    inlineCodeOpenMarker: string;
    inlineCodeCloseMarker: string;
  }) => {
    document.querySelectorAll('code').forEach(el => {
      if (el.closest('pre') || el.parentElement?.closest('code')) return;
      el.insertAdjacentText('afterbegin', inlineCodeOpenMarker);
      el.insertAdjacentText('beforeend', inlineCodeCloseMarker);
    });
    document.querySelectorAll('pre').forEach(el => {
      // Syntax highlighters can produce nested <pre> elements. Mark the
      // outermost block once so nested markers do not become code content.
      if (el.parentElement?.closest('pre')) return;
      el.insertAdjacentText('afterbegin', preOpenMarker);
      el.insertAdjacentText('beforeend', preCloseMarker);
    });
    document.querySelectorAll('blockquote').forEach(el => {
      const p = document.createElement('span');
      p.textContent = '> ';
      el.prepend(p);
    });
    // Flush the pending lifecycle update from our DOM mutations so
    // AIPageContentAgent::GetAIPageContent runs synchronously (where
    // ScopedForceActivatableDisplayLocks can unlock <details> / hidden=until-found)
    // instead of deferring into DidFinishPostLifecycleSteps where style/layout
    // invalidation is disallowed.
    return new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  }, {
    preOpenMarker: PRE_OPEN_MARKER,
    preCloseMarker: PRE_CLOSE_MARKER,
    inlineCodeOpenMarker: INLINE_CODE_OPEN_MARKER,
    inlineCodeCloseMarker: INLINE_CODE_CLOSE_MARKER,
  });
}

export async function fetchDistilledBase64(url: string) {
  const {chromium} = await import('playwright');
  let browser;
  try {
    browser = await chromium.launch({channel: 'chromium'});
    const context = await browser.newContext();
    const page = await context.newPage();

    // Create a CDP session to the page
    const client = await page.context().newCDPSession(page);

    // Enable the Page domain for experimental commands
    await client.send('Page.enable');

    const response = await page.goto(url, {waitUntil: 'load'});
    if (!response || !response.ok()) {
      throw new Error(`HTTP error! status: ${response ? response.status() : 'unknown'} when fetching ${url}`);
    }

    // Bridge the visual gap: Inject text markers to preserve semantic HTML bounds
    await injectSemanticMarkers(page);

    // Page.getAnnotatedPageContent returns distilled/annotated HTML content
    const {content} = await client.send('Page.getAnnotatedPageContent');

    await browser.close();
    return content;
  } catch (error) {
    if (browser) await browser.close();
    throw error;
  }
}

export async function processPage(url: string) {
  const base64Content = await fetchDistilledBase64(url);
  return decodeAnnotatedPageContent(base64Content);
}

function outputResult(decodedProto: AnnotatedPageContent, toMarkdown: boolean) {
  if (toMarkdown) {
    console.log(convertToMarkdown(decodedProto));
  } else {
    console.log(JSON.stringify(decodedProto, null, 2));
  }
}

// Check if running as a standalone script
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';

const isMain = process.argv[1] && (
  fileURLToPath(import.meta.url) === process.argv[1] ||
  fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1])
);

if (isMain) {
  const toMarkdown = !process.argv.includes('--json');
  const isBase64Stdin = process.argv.includes('--base64-stdin');

  if (isBase64Stdin) {
    let base64Data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
      base64Data += chunk;
    });
    process.stdin.on('end', () => {
      try {
        const decodedProto = decodeAnnotatedPageContent(base64Data.trim());
        outputResult(decodedProto, toMarkdown);
      } catch (err) {
        console.error('Error decoding base64:', (err as Error).message);
        process.exit(1);
      }
    });
  } else {
    const url = process.argv.find(arg => arg.startsWith('http') || arg.startsWith('file'));

    if (!url) {
      console.log(`
Usage (URL fetches via Playwright): chromium-clean-markdown [--json] <URL>
Usage (Base64 stdin bypasses Playwright): chromium-clean-markdown --base64-stdin [--json] < base64.txt

Example (Outputs Markdown): chromium-clean-markdown https://www.debugbear.com/blog/content-visibility-api
Example (Outputs JSON): chromium-clean-markdown --json https://www.debugbear.com/blog/content-visibility-api
      `);
      process.exit(1);
    }

    processPage(url)
      .then(decodedProto => {
        outputResult(decodedProto, toMarkdown);
      })
      .catch(err => {
        console.error('Error:', err.message);
        process.exit(1);
      });
  }
}
